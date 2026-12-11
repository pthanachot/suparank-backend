/**
 * Sitemap Crawler Service
 *
 * Crawls a site (or one sitemap file), checks every URL it lists or links to,
 * compares with the previous crawl, and generates sitemap XML / CSV.
 *
 * Features:
 * - robots.txt compliance (fetch, cache, obey Disallow/Allow)
 * - Sitemap-file mode: a URL that serves a sitemap is checked as that sitemap
 *   only (test report 2026-12-07 S1)
 * - Sitemap metadata (lastmod / changefreq / priority) kept from the source,
 *   never invented (S2)
 * - The page cap is spread across child sitemaps, and what was skipped is
 *   counted (S3)
 * - Every checked URL is stored, including redirects, errors and blocked
 *   fetches, each with a plain-language reason (S4, S5, S8)
 * - Bot-protection detection (Cloudflare, DataDome, ...) marks a crawl
 *   'blocked' instead of 'completed' (S5)
 * - Redirects are followed and recorded; the entered URL's final host is the
 *   crawl's host (S8)
 * - A per-organization crawl queue: a second crawl waits and starts by itself
 *   (S6)
 * - Crawl depth, response time, crawl history (last N runs)
 */

const cheerio = require('cheerio');
const zlib = require('zlib');
const { URL, domainToUnicode } = require('url');
const dns = require('dns');
const { assertUrlAllowed } = require('./ssrfGuard');
const { withLock, LockBusyError } = require('./orgLock');
const Sitemap = require('../models/Sitemap');
const CrawlPage = require('../models/CrawlPage');

// ─── Configuration ────────────────────────────────────────────────────────────

const DEFAULT_MAX_PAGES = 500;
const CONCURRENCY = 5;
const REQUEST_DELAY_MS = 100;
const REQUEST_TIMEOUT_MS = 20000;
const PROGRESS_SAVE_INTERVAL = 10;
const MAX_CRAWL_HISTORY = 10; // keep last N crawl runs
const HISTORY_SAMPLE = 20; // URLs kept per list (new / removed / errors) in each history entry
const MAX_FINDINGS = 12;       // plain-language notes per crawl
const MAX_FINDING_CHARS = 400; // per note (URLs inside are shortened first)
// Sitemap reading budget, per crawl (was per seed). Bounds a hostile or huge
// sitemapindex: at most this many sitemap documents are fetched per crawl.
const MAX_SITEMAP_DOCS = 50;
const MAX_SITEMAP_DEPTH = 5;  // cap nested sitemapindex recursion depth
const MAX_SITEMAP_SEEDS = 10; // cap seed sitemaps per crawl (robots may list many Sitemap: lines)
// S3: to say "100 of N" and to sample across child sitemaps, child sitemaps are
// read past the page cap, up to this many listed URLs (then the count is a
// lower bound and the UI says "at least").
const MAX_SITEMAP_URLS_PARSED = 100000;
// Scaled to the plan: a 100-page crawl reads up to 20,000 listed URLs (enough
// to say "100 of 20,000+"), a 1,000-page crawl up to 50,000, 2,000+ pages up
// to 100,000. Every listed URL read is held in memory for the whole crawl,
// and the 3 AM cron runs many organizations' crawls at once.
function sitemapUrlBudget(maxPages) {
  return Math.min(MAX_SITEMAP_URLS_PARSED, Math.max(20000, (maxPages || 0) * 50));
}
const MAX_SITEMAP_BYTES = 50 * 1024 * 1024; // sitemaps protocol limit (uncompressed)
const SITEMAP_FETCH_CONCURRENCY = 4;
// A crawl claimed 'crawling' whose doc has not been touched for this long is
// treated as dead when deciding whether the org's queue may advance.
const STALE_CRAWL_MS = 30 * 60 * 1000;
// S20: crawl frequencies. 'manual' has no automatic crawls.
const SCHEDULE_MS = {
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
  monthly: 30 * 24 * 60 * 60 * 1000,
};
// Statuses a crawl may start from. 'queued' is claimable by the queue drain
// and the cron; a manual trigger on a queued sitemap is a 409 instead.
const CLAIMABLE_STATUSES = ['idle', 'completed', 'error', 'blocked', 'queued'];
const MANUAL_CLAIMABLE_STATUSES = ['idle', 'completed', 'error', 'blocked'];

// One user agent for every request (robots.txt, sitemaps, pages), documented
// at /bot so site owners can allow it (S5).
const BOT_UA = 'Mozilla/5.0 (compatible; SupaRankBot/1.0; +https://suparank.ai/bot)';

// Increase undici's connect timeout (default 10s is too short for slow sites)
let fetchDispatcher;
try {
  const { Agent } = require('undici');
  fetchDispatcher = new Agent({ connect: { timeout: 20000 } });
} catch { /* undici not available as separate module, use defaults */ }

// ─── Injectable dependencies (test seams) ──────────────────────────────────────
// Production behavior is unchanged: every field defaults to the real implementation.
// The crawler's only non-deterministic surfaces are network egress, DNS resolution,
// and the clock — routing them through swappable module-level deps makes crawlSite()
// hermetically testable. Tests override via __setTestDeps() and restore with
// __resetTestDeps(). See SITE-SITEMAP-TEST-PLAN.md §0.
const defaultDeps = {
  // Late-bound so a globally-installed fetch mock is still honored by default.
  fetchImpl: (url, opts) => globalThis.fetch(url, opts),
  dispatcher: fetchDispatcher, // undici Agent, or undefined if undici is unavailable
  resolver: (hostname) => dns.promises.lookup(hostname, { all: true }),
  now: () => Date.now(),       // logical clock: TTLs, scheduling, timestamps (not latency)
  delayMs: REQUEST_DELAY_MS,   // per-page politeness delay; tests override to 0 for load runs
  // Structured metric sink (Phase 6 §12 observability). Default logs a JSON line
  // an SLO pipeline can scrape: crawl success rate, duration p50/p99, pages/crawl,
  // errors-by-reason. Overridable so tests assert the shape / prod ships to a real sink.
  onMetric: (m) => console.log("[sitemap-crawler][metric]", JSON.stringify(m)),
  // S6: start the next queued crawl of the org when one ends. Tests that don't
  // exercise the queue may turn it off so no DB work outlives the test.
  autoDrain: true,
  // A drain that failed (a jammed crawl lock, a database error) tries again
  // after this many ms instead of waiting for the per-minute sweep.
  drainRetryMs: 10000,
  // The per-org crawl lock: a dead holder frees it after ttlMs; a caller
  // waits up to waitMs. Tests shorten the wait.
  crawlLock: { ttlMs: 30000, waitMs: 20000 },
  // S14: change / failure notifications. Overridable so tests can observe them.
  notify: null,
};
let deps = { ...defaultDeps };

// Single network egress point. All fetches in this module go through here so a test
// can intercept every request via deps.fetchImpl, and the dispatcher-injection lives
// in exactly one place instead of being copy-pasted across the three fetchers.
const MAX_REDIRECTS = 5;
// URLs longer than this are not followed or stored (sitemaps cap <loc> at
// 2,048 characters; browsers struggle well before 8 KB).
const MAX_URL_CHARS = 4096;

/**
 * GET with manual, re-validated redirects. Returns the final response plus the
 * redirect chain ([{ url, status }], one entry per 3xx hop) and the final URL,
 * so callers can record a redirect as a redirect (S8) instead of as the page
 * it lands on.
 */
async function httpGetTracked(url, opts = {}) {
  // SSRF guard: validate BEFORE every egress — including each redirect hop.
  // Redirects are followed MANUALLY (redirect:'manual') and re-validated, so a
  // public host that 302s to a private/internal target is refused instead of
  // being transparently followed by fetch. Hostnames resolve through the
  // injectable resolver seam (hermetic in tests). NOTE: the resolved IP is not
  // pinned, so a DNS-rebinding window remains between this check and fetch's own
  // resolution — an accepted residual risk covered by monitoring (plan §4).
  let currentUrl = url;
  const chain = [];
  for (;;) {
    await assertUrlAllowed(currentUrl, { resolver: deps.resolver });
    const finalOpts = { ...opts, redirect: 'manual' };
    if (deps.dispatcher) finalOpts.dispatcher = deps.dispatcher;
    const res = await deps.fetchImpl(currentUrl, finalOpts);

    const status = res.status || 0;
    const location = (status >= 300 && status < 400 && res.headers && res.headers.get)
      ? res.headers.get('location')
      : null;
    if (!location) return { res, finalUrl: currentUrl, chain }; // not a redirect — hand back as-is

    chain.push({ url: currentUrl, status });
    if (chain.length > MAX_REDIRECTS) throw new Error(`SSRF: too many redirects starting at ${url}`);
    // A giant Location would end up stored as a row URL and in history.
    if (location.length > MAX_URL_CHARS) throw new Error('Redirect address too long');
    // Free the socket of the redirect hop before following it.
    try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* ignore */ }
    currentUrl = new URL(location, currentUrl).href; // resolve relative Location
  }
}

async function httpGet(url, opts = {}) {
  return (await httpGetTracked(url, opts)).res;
}

// Logical clock. Governs cache TTLs, nextCrawlAt scheduling, and lastmod stamps —
// NOT response-latency measurement, which stays on real Date.now() by design.
function nowMs() {
  return deps.now();
}

// DNS resolution seam. The SSRF guard in httpGet resolves through deps.resolver
// (so hostname checks are hermetic in tests); this thin wrapper exposes the same
// resolver for direct use/tests. Overriding deps.resolver controls what both see.
function resolveHost(hostname) {
  return deps.resolver(hostname);
}

// File extensions to skip (not HTML pages)
const SKIP_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.svg', '.webp', '.ico', '.bmp', '.avif',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.zip', '.rar', '.tar', '.gz', '.7z',
  '.mp3', '.mp4', '.avi', '.mov', '.wmv', '.webm', '.ogg',
  '.css', '.js', '.map', '.woff', '.woff2', '.ttf', '.eot',
  '.json', '.rss', '.atom',
]);

// ─── robots.txt ──────────────────────────────────────────────────────────────

/** In-memory cache: domain → { rules, fetchedAt } */
const robotsCache = new Map();
const ROBOTS_TTL_MS = 24 * 60 * 60 * 1000; // 24h

/**
 * Fetch and parse robots.txt for a domain. Returns an array of
 * { allow: boolean, path: string } rules for our user-agent.
 */
async function fetchRobotsTxt(origin, { fresh = false } = {}) {
  const cached = robotsCache.get(origin);
  if (!fresh && cached && nowMs() - cached.fetchedAt < ROBOTS_TTL_MS) {
    return cached;
  }

  let rules = [];
  let sitemapUrls = [];
  const controller = new AbortController();
  // The timeout also covers reading the body: a server that trickles
  // robots.txt must not hold the crawl.
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await httpGet(`${origin}/robots.txt`, {
      signal: controller.signal,
      headers: { 'User-Agent': BOT_UA },
    });

    if (res.ok) {
      const text = await readTextLimited(res, MAX_ROBOTS_BYTES);
      const parsed = parseRobotsTxt(text);
      rules = parsed.rules;
      sitemapUrls = parsed.sitemapUrls;
    } else {
      discardBody(res);
    }
  } catch {
    // robots.txt unreachable → allow everything
  } finally {
    clearTimeout(timeout);
  }

  const entry = { rules, sitemapUrls, fetchedAt: nowMs() };
  robotsCache.set(origin, entry);
  return entry;
}

/**
 * Parse robots.txt content. Extracts rules for our bot or the wildcard agent.
 *
 * Critical correctness rule (per RFC 9309 §2.2.1): a "group" is one or more
 * consecutive User-agent lines followed by one or more rules. A new
 * User-agent line that follows a rule line starts a NEW group — its agents
 * should NOT inherit prior groups' agents.
 *
 * Smoking-gun bug we fixed: previously currentAgents was never cleared
 * between groups, so `Disallow: /` under `User-agent: Roverbot` would also
 * get attributed to `User-agent: *` from the prior group, blocking every
 * path for our crawler (which falls back to wildcard rules). This was the
 * cause of the paulgraham.com and techcrunch.com "thin result" mysteries.
 */
function parseRobotsTxt(text) {
  const lines = text.split('\n').map((l) => l.trim());
  const sitemapUrls = [];
  let currentAgents = [];
  let allRules = []; // rules under User-agent: *
  let botRules = []; // rules under User-agent: SupaRankBot
  let foundBot = false;
  let sawRuleInGroup = false; // tracks transition from rules → next group

  for (const line of lines) {
    if (line.startsWith('#') || line === '') continue;

    const sitemapMatch = line.match(/^Sitemap:\s*(.+)/i);
    if (sitemapMatch) {
      sitemapUrls.push(sitemapMatch[1].trim());
      continue;
    }

    const agentMatch = line.match(/^User-agent:\s*(.+)/i);
    if (agentMatch) {
      // Start of a NEW group: a User-agent line that follows a rule line
      // closes the previous group and opens a new one. Consecutive
      // User-agent lines (no rule between) are part of the same group.
      if (sawRuleInGroup) {
        currentAgents = [];
        sawRuleInGroup = false;
      }
      currentAgents.push(agentMatch[1].trim().toLowerCase());
      continue;
    }

    const disallowMatch = line.match(/^Disallow:\s*(.*)/i);
    const allowMatch = line.match(/^Allow:\s*(.*)/i);

    if (disallowMatch || allowMatch) {
      sawRuleInGroup = true;
      // Any rule line, even an empty "Disallow:", means the site wrote a
      // group for SupaRankBot: that group wins over "*" (the usual way to
      // allow one bot while blocking the rest).
      if (currentAgents.includes('suparankbot')) foundBot = true;
      const isAllow = !!allowMatch;
      const path = (isAllow ? allowMatch[1] : disallowMatch[1]).trim();
      if (!path && !isAllow) continue; // empty Disallow = allow all

      const rule = { allow: isAllow, path };

      for (const agent of currentAgents) {
        if (agent === 'suparankbot') {
          botRules.push(rule);
          foundBot = true;
        } else if (agent === '*') {
          allRules.push(rule);
        }
      }
    }
  }

  // Prefer bot-specific rules; fall back to wildcard
  const rules = foundBot ? botRules : allRules;
  return { rules, sitemapUrls };
}

/**
 * Check if a URL path is allowed by robots.txt rules.
 * Longer paths take priority (most specific match wins).
 */
function isAllowedByRobots(urlPath, rules) {
  if (rules.length === 0) return true;

  let bestMatch = null;
  let bestLen = -1;

  for (const rule of rules) {
    // Convert robots wildcard pattern to check
    if (urlPath.startsWith(rule.path) || rule.path === '/') {
      if (rule.path.length > bestLen) {
        bestLen = rule.path.length;
        bestMatch = rule;
      }
    }
  }

  if (!bestMatch) return true;
  return bestMatch.allow;
}

// ─── Domains ──────────────────────────────────────────────────────────────────

function stripWww(host) {
  return String(host || '').toLowerCase().replace(/^www\./, '');
}

// Second-level public suffixes common among SupaRank's customers. Used only to
// decide which hosts a SITEMAP FILE may list (a sitemap on image.example.co.th
// listing www.example.co.th pages is normal), never to widen a site crawl.
const TWO_LEVEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'co.th', 'ac.th', 'go.th', 'or.th', 'in.th', 'net.th',
  'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'ne.jp', 'or.jp', 'co.kr', 'co.in', 'co.za',
  'com.br', 'com.mx', 'com.ar', 'com.sg', 'com.my', 'com.ph', 'com.vn', 'com.tr', 'com.cn',
  'com.hk', 'com.tw', 'co.id', 'co.il', 'com.sa', 'com.eg', 'com.pk', 'com.ng',
  // Hosting platforms: every subdomain is a different owner's site.
  'github.io', 'gitlab.io', 'wordpress.com', 'blogspot.com', 'netlify.app', 'vercel.app',
  'pages.dev', 'web.app', 'firebaseapp.com', 'herokuapp.com', 'wixsite.com', 'squarespace.com',
]);

function registrableDomain(host) {
  const parts = stripWww(host).split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const lastTwo = parts.slice(-2).join('.');
  if (TWO_LEVEL_SUFFIXES.has(lastTwo)) return parts.slice(-3).join('.');
  return lastTwo;
}

// ─── Sitemap.xml parser ──────────────────────────────────────────────────────

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeXmlText(raw) {
  let s = String(raw == null ? '' : raw).trim();
  const cdata = s.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdata) s = cdata[1].trim();
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return Number.isFinite(code) ? String.fromCodePoint(code) : m; } catch { return m; }
    }
    return XML_ENTITIES[e.toLowerCase()] ?? m;
  });
}

// Longest value kept from a sitemap field. The protocol caps <loc> at 2,048
// characters; anything far longer is garbage (or hostile) and is skipped, so
// a crafted file can't bloat rows, stats or history.
const MAX_LOC_CHARS = 4096;
const MAX_FIELD_CHARS = 200;

// Copy a substring into its own string. V8 keeps slices of a large string
// pointing at the whole parent, so a lastmod sliced out of a 9 MB sitemap
// would keep all 9 MB alive for the rest of the crawl.
function detachString(s) {
  return s == null ? s : Buffer.from(s, 'utf8').toString('utf8');
}

/**
 * Linear-time scan of a sitemap document (test report review: the regex
 * parser was quadratic on malformed input, e.g. thousands of unclosed <loc>
 * or "<url " with no ">", and froze the event loop for minutes).
 *
 * Every step moves forward with indexOf, so the work is O(length of text).
 * The first <urlset> or <sitemapindex> element decides the kind. Records are
 * the <url> (or <sitemap>) elements: each ends at its closing tag, at the next
 * opening tag of the same name, or at the end of the text (a truncated file
 * still yields its last complete <loc>). Inside a record, an unprefixed field
 * (<loc>) wins over a prefixed one (<image:loc>, <ns:loc>), as before.
 * Comments, processing instructions and declarations are skipped; CDATA is
 * text. Each record is handed to onRecord({ loc, lastmod, changefreq,
 * priority }) (raw, undecoded field text) as soon as it ends; onRecord may
 * return false to stop the scan. Returns { kind, stopped }.
 */
const SITEMAP_FIELDS = new Set(['loc', 'lastmod', 'changefreq', 'priority']);
function scanSitemap(body, onRecord, onKind = () => {}) {
  const len = body.length;
  let kind = null;      // 'urlset' | 'index'
  let recordName = null; // 'url' | 'sitemap'
  let rec = null;        // { plain: {}, prefixed: {} }
  let field = null;      // { name, prefixed, start }
  let stopped = false;

  const closeRecord = () => {
    if (rec && !stopped) {
      const pick = (name) => (name in rec.plain ? rec.plain[name] : (name in rec.prefixed ? rec.prefixed[name] : undefined));
      if (onRecord({ loc: pick('loc'), lastmod: pick('lastmod'), changefreq: pick('changefreq'), priority: pick('priority') }) === false) stopped = true;
    }
    rec = null;
    field = null;
  };

  let i = body.indexOf('<');
  while (!stopped && i !== -1 && i < len) {
    // Comments, CDATA, processing instructions, declarations.
    if (body.startsWith('<!--', i)) {
      const e = body.indexOf('-->', i + 4);
      if (e === -1) break;
      i = body.indexOf('<', e + 3);
      continue;
    }
    if (body.startsWith('<![CDATA[', i)) {
      const e = body.indexOf(']]>', i + 9);
      if (e === -1) break;
      i = body.indexOf('<', e + 3); // CDATA is field text: the field slice covers it
      continue;
    }
    if (body.startsWith('<?', i)) {
      const e = body.indexOf('?>', i + 2);
      if (e === -1) break;
      i = body.indexOf('<', e + 2);
      continue;
    }
    if (body.startsWith('<!', i)) {
      const e = body.indexOf('>', i + 2);
      if (e === -1) break;
      i = body.indexOf('<', e + 1);
      continue;
    }
    const gt = body.indexOf('>', i + 1);
    if (gt === -1) break; // no tag can complete after this point
    let j = i + 1;
    const closing = body.charCodeAt(j) === 47; // '/'
    if (closing) j++;
    let k = j;
    while (k < gt) {
      const c = body.charCodeAt(k);
      // name characters: letters, digits, '_', '-', '.', ':'
      if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 45 || c === 46 || c === 58) k++;
      else break;
    }
    const qname = body.slice(j, k).toLowerCase();
    const colon = qname.lastIndexOf(':');
    const local = colon === -1 ? qname : qname.slice(colon + 1);
    const prefixed = colon !== -1;
    const selfClosing = body.charCodeAt(gt - 1) === 47;

    if (!kind) {
      if (!closing && local === 'urlset') { kind = 'urlset'; recordName = 'url'; onKind(kind); }
      else if (!closing && local === 'sitemapindex') { kind = 'index'; recordName = 'sitemap'; onKind(kind); }
    } else if (local === recordName) {
      if (closing) closeRecord();
      else { closeRecord(); if (!selfClosing) rec = { plain: {}, prefixed: {} }; }
    } else if (rec && SITEMAP_FIELDS.has(local)) {
      const slot = prefixed ? rec.prefixed : rec.plain;
      if (!closing) {
        // Keep the first opening of a field until it closes.
        if (!(field && field.name === local && field.prefixed === prefixed) && !(local in slot) && !selfClosing) {
          field = { name: local, prefixed, start: gt + 1 };
        }
      } else if (field && field.name === local && field.prefixed === prefixed) {
        if (!(local in slot)) {
          const max = local === 'loc' ? MAX_LOC_CHARS : MAX_FIELD_CHARS;
          slot[local] = i - field.start > max * 2 + 64 ? null : body.slice(field.start, i);
        }
        field = null;
      }
    }
    i = body.indexOf('<', gt + 1);
  }
  closeRecord();
  return { kind, stopped };
}

// Decode one raw field value; null when absent, empty or too long.
function fieldValue(raw, max) {
  if (raw == null) return null;
  const v = decodeXmlText(raw);
  if (!v || v.length > max) return null;
  return v;
}

const CHANGEFREQS = new Set(['always', 'hourly', 'daily', 'weekly', 'monthly', 'yearly', 'never']);
const CHANGEFREQ_CANON = new Map([...CHANGEFREQS].map((c) => [c, c]));

/**
 * Parse a sitemap document. Returns { kind: 'index', children } for a
 * <sitemapindex>, { kind: 'urlset', entries } for a <urlset> (each entry keeps
 * the sitemap's own lastmod / changefreq / priority, null when absent: S2), or
 * { kind: 'invalid' } for anything else (HTML, JSON, an empty body).
 * A linear scan (no DOM, no backtracking regex), so a 50,000-URL file parses
 * fast and a malformed one can't stall the server.
 *
 * `onEntry(entry)`: stream the <url> entries instead of building the array
 * (return false to stop; `stopped` is then true). Index children are capped
 * at MAX_INDEX_CHILDREN (`childrenCut`): only MAX_SITEMAP_DOCS files are
 * read per crawl anyway.
 */
const MAX_INDEX_CHILDREN = 5000;
function parseSitemapXml(text, { onEntry = null } = {}) {
  const body = String(text || '');
  const children = [];
  const entries = [];
  let childrenCut = false;
  let isIndex = false;
  // The root comes first, so by the first record the kind is known.
  const { kind, stopped } = scanSitemap(body, (r) => {
    if (isIndex) {
      if (children.length >= MAX_INDEX_CHILDREN) { childrenCut = true; return false; }
      const loc = fieldValue(r.loc, MAX_LOC_CHARS);
      if (loc) children.push(detachString(loc));
      return true;
    }
    const loc = fieldValue(r.loc, MAX_LOC_CHARS);
    if (!loc) return true;
    const lastmodRaw = fieldValue(r.lastmod, MAX_FIELD_CHARS);
    const changefreqRaw = (fieldValue(r.changefreq, MAX_FIELD_CHARS) || '').toLowerCase();
    const priorityRaw = fieldValue(r.priority, MAX_FIELD_CHARS);
    const priorityNum = priorityRaw == null || priorityRaw === '' ? NaN : Number(priorityRaw);
    const entry = {
      loc,
      lastmod: lastmodRaw ? detachString(lastmodRaw.slice(0, 40)) : null,
      changefreq: CHANGEFREQ_CANON.get(changefreqRaw) || null,
      priority: Number.isFinite(priorityNum) && priorityNum >= 0 && priorityNum <= 1 ? priorityNum : null,
    };
    if (onEntry) return onEntry(entry);
    entries.push(entry);
    return true;
  }, (k) => { isIndex = k === 'index'; });
  if (kind === 'index') return { kind: 'index', children, entries: [], childrenCut };
  if (kind === 'urlset') return { kind: 'urlset', children: [], entries, stopped };
  return { kind: 'invalid', children: [], entries: [] };
}

// ─── Bounded body reads ──────────────────────────────────────────────────────
// Every response body is read through a byte counter that stops (and cancels
// the download) at a limit. The limit applies to the bytes fetch hands us,
// which are already DECODED when the server used Content-Encoding: gzip, so a
// small compressed answer can't inflate past the limit either. (Content-Length
// is not used to decide: with Content-Encoding it is the compressed size.)
const MAX_HTML_BYTES = 5 * 1024 * 1024;      // a page; the rest of a bigger page is ignored
const MAX_ROBOTS_BYTES = 512 * 1024;         // Google reads the first 500 KiB of robots.txt
const MAX_ERROR_BODY_BYTES = 64 * 1024;      // enough to recognise a bot-protection page

function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.from(String(chunk));
}

/**
 * Read at most `maxBytes` of a response body. Returns { buf, truncated }.
 * Works with a web ReadableStream (undici fetch), a Node stream / async
 * iterable, or a plain object with arrayBuffer() / text() (test fakes).
 */
async function readBodyLimited(res, maxBytes) {
  if (!res) return { buf: Buffer.alloc(0), truncated: false };
  const body = res.body;
  const chunks = [];
  let total = 0;
  let truncated = false;
  const take = (chunk) => {
    const b = toBuffer(chunk);
    if (total + b.length > maxBytes) {
      chunks.push(b.subarray(0, maxBytes - total));
      total = maxBytes;
      truncated = true;
      return false;
    }
    chunks.push(b);
    total += b.length;
    return true;
  };
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && !take(value)) break;
      }
    } finally {
      if (truncated) { try { await reader.cancel(); } catch { /* ignore */ } }
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    return { buf: Buffer.concat(chunks, total), truncated };
  }
  if (body && typeof body !== 'string' && typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) {
      if (!take(chunk)) break; // leaving the loop destroys / cancels the stream
    }
    return { buf: Buffer.concat(chunks, total), truncated };
  }
  if (typeof res.arrayBuffer === 'function') {
    const b = toBuffer(await res.arrayBuffer());
    return { buf: b.length > maxBytes ? b.subarray(0, maxBytes) : b, truncated: b.length > maxBytes };
  }
  if (typeof res.text === 'function') {
    const t = await res.text();
    const b = Buffer.from(typeof t === 'string' ? t : '', 'utf8');
    return { buf: b.length > maxBytes ? b.subarray(0, maxBytes) : b, truncated: b.length > maxBytes };
  }
  return { buf: Buffer.alloc(0), truncated: false };
}

async function readTextLimited(res, maxBytes) {
  const { buf } = await readBodyLimited(res, maxBytes);
  return buf.toString('utf8');
}

// Free the connection of a response whose body we won't read.
function discardBody(res) {
  try { if (res && res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {}); } catch { /* ignore */ }
}

/**
 * Gunzip at most `maxBytes` of output. A gzip bomb stops at the limit (the
 * inflater is destroyed), and a file cut short still yields what it holds.
 */
function gunzipLimited(buf, maxBytes) {
  return new Promise((resolve, reject) => {
    const gz = zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(Buffer.concat(chunks, total)); } };
    gz.on('data', (c) => {
      if (done) return;
      if (total + c.length >= maxBytes) {
        chunks.push(c.subarray(0, maxBytes - total));
        total = maxBytes;
        finish();
        gz.destroy();
        return;
      }
      chunks.push(c);
      total += c.length;
    });
    gz.on('end', finish);
    gz.on('error', (err) => {
      if (done) return;
      if (total > 0) finish();
      else { done = true; reject(err); }
    });
    gz.end(buf);
  });
}

// Read a sitemap body as text, transparently un-gzipping a raw .xml.gz file
// (a server that sends Content-Encoding: gzip is already decoded by fetch).
// Both the download and the un-gzipped text stop at `maxBytes`.
async function readBodyText(res, maxBytes = MAX_SITEMAP_BYTES) {
  const { buf } = await readBodyLimited(res, maxBytes);
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return (await gunzipLimited(buf, maxBytes)).toString('utf8');
  }
  return buf.toString('utf8');
}

// A URL shortened for a plain-language note (the full URL is in the rows).
function shortUrl(u, max = 200) {
  const v = String(u == null ? '' : u);
  return v.length > max ? `${v.slice(0, max - 1)}…` : v;
}

function looksLikeSitemapUrl(url) {
  try {
    return /\.xml(\.gz)?$/i.test(new URL(url).pathname) || /sitemap/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

// The URL names a sitemap FILE (S1): it must then be read as one, and an
// unreadable file is an error, never a silent whole-site crawl.
function isSitemapFilePath(url) {
  try { return /\.xml(\.gz)?$/i.test(new URL(url).pathname); } catch { return false; }
}

// Could not tell this time (network, timeout, 5xx, bot block, 429, or a
// 401/403 from a WAF or CDN with no vendor signature). Only a 404 / 410, an
// invalid file or a file read whole says what a sitemap lists. A 401/403 on a
// location we only GUESSED (/sitemap.xml with no robots.txt line) is the
// usual "no such file" answer of some hosts, so it is not an outage there.
const SITEMAP_TRANSIENT_STATUSES = new Set([401, 403, 408, 425, 429]);
function isTransientSitemapFailure(f) {
  if (!f || f.kind !== 'failed') return false;
  if (!f.status || f.status >= 500 || f.blockedBy) return true;
  if (f.status === 429) return true;
  return SITEMAP_TRANSIENT_STATUSES.has(f.status) && !f.guess;
}

/** Fetch one sitemap document as text. Never throws. */
async function fetchSitemapDocOnce(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const { res, finalUrl } = await httpGetTracked(url, {
      signal: controller.signal,
      // S34: always ask for a fresh copy of the sitemap.
      headers: { 'User-Agent': BOT_UA, 'Accept': 'application/xml, text/xml;q=0.9, */*;q=0.5', 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' },
    });
    const status = res.status || 0;
    const ok = typeof res.ok === 'boolean' ? res.ok : (status >= 200 && status < 300);
    if (!ok) {
      let sample = '';
      try { sample = await readTextLimited(res, MAX_ERROR_BODY_BYTES); } catch { /* ignore */ }
      return { kind: 'failed', children: [], entries: [], status, finalUrl, blockedBy: detectBotProtection(status, res.headers, sample) };
    }
    // A challenge answered with 2xx (AWS WAF uses 202) is not a sitemap.
    const challenge = detectChallengeHeaders(res.headers);
    if (challenge) {
      discardBody(res);
      return { kind: 'failed', children: [], entries: [], status, finalUrl, blockedBy: challenge };
    }
    // Parsed by readSitemaps, which knows how many entries this file may add.
    const text = await readBodyText(res);
    return { kind: 'text', text, children: [], entries: [], status, finalUrl, blockedBy: null, ageSeconds: cachedAgeSeconds(res.headers) };
  } catch (err) {
    return { kind: 'failed', children: [], entries: [], status: 0, finalUrl: url, blockedBy: null, error: friendlyFetchError(err, hostOf(url)) };
  } finally {
    clearTimeout(timeout);
  }
}

// ─── Stale CDN copies (S34) ──────────────────────────────────────────────────
// Some CDNs ignore "Cache-Control: no-cache" on the request and even the
// site's own "no-store": The Verge's news sitemap came back with "Age: 89520"
// (a 25-hour-old copy, 20 stories, the newest from the day before) while the
// same URL with a cache-busting query string came back fresh ("Age: 0", 35
// stories). A copy that a shared cache has held for more than 10 minutes is
// fetched once more with a query string the CDN has not cached; the fresh copy
// is used when it is a sitemap, the old one otherwise.
const STALE_SITEMAP_AGE_S = 600;
const CACHE_BUST_PARAM = '_sr';

/** Seconds a shared cache says it has held this response ("Age"), or 0. */
function cachedAgeSeconds(headers) {
  const v = Number(headerOf(headers, 'age'));
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function withCacheBuster(url) {
  try {
    const u = new URL(url);
    u.searchParams.set(CACHE_BUST_PARAM, String(Math.floor(nowMs() / 1000)));
    return u.href;
  } catch { return null; }
}

/** "25 hours", "40 minutes": the age of a stale copy, for a crawl note. */
function ageText(seconds) {
  const m = Math.round(seconds / 60);
  if (m < 90) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.round(seconds / 3600);
  if (h < 48) return `${h} hours`;
  return `${Math.round(seconds / 86400)} days`;
}

/** True when a fetched copy is one a shared cache has held too long (S34). */
function isStaleCopy(doc) {
  return !!doc && doc.kind === 'text' && doc.ageSeconds > STALE_SITEMAP_AGE_S;
}

/**
 * `first` is a stale copy already in hand. Ask once more with a cache-busting
 * query string and return the copy to use, with `stale: { ageSeconds,
 * refreshed }`. Never throws. The second copy counts as fresh only when the
 * CDN says it is young: a CDN whose cache key ignores the query string
 * (CloudFront's default policy, Cloudflare's "ignore query string") answers
 * with the same old object. When no fresh copy comes back, the younger of
 * the two is used and the note says it may be missing new URLs.
 */
async function refreshStaleDoc(first, url) {
  // The sitemap's own address, without the cache-buster: relative <loc>s
  // and the "sitemaps used" list use it.
  const base = first.finalUrl || url;
  const busted = withCacheBuster(base);
  const fresh = busted ? await fetchSitemapDocOnce(busted) : null;
  const usable = !!fresh && fresh.kind === 'text' && /<(?:[\w.-]+:)?(urlset|sitemapindex)\b/i.test(fresh.text.slice(0, 4096));
  if (usable && !(fresh.ageSeconds > STALE_SITEMAP_AGE_S)) {
    return { ...fresh, finalUrl: base, stale: { ageSeconds: first.ageSeconds, refreshed: true } };
  }
  const keep = usable && fresh.ageSeconds < first.ageSeconds ? { ...fresh, finalUrl: base } : first;
  return { ...keep, stale: { ageSeconds: keep.ageSeconds, refreshed: false } };
}

/**
 * Fetch one sitemap document. Never throws. A copy served stale by a CDN is
 * replaced by a fresh one when possible (S34); `stale` then says so.
 */
async function fetchSitemapDoc(url) {
  const first = await fetchSitemapDocOnce(url);
  return isStaleCopy(first) ? refreshStaleDoc(first, url) : first;
}

/**
 * Read sitemap files level by level (seeds, then their children interleaved
 * across parents). Returns:
 *   lists:    [{ sitemapUrl, entries }] one per <urlset> read, in a stable order
 *   urlCount: unique same-site URLs listed in what was read
 *   exact:    false when some sitemap files were skipped (budget or depth)
 *   docsRead, skippedDocs, failed: [{ url, status, blockedBy, kind, error }]
 * `sameSite(url)` decides which child sitemaps and which <loc>s count.
 * `prefetched` maps a URL to an already-parsed document (the start URL in
 * sitemap mode), so it is not fetched twice. `guess`: the seeds are guessed
 * locations (/sitemap.xml with no robots.txt line), see
 * isTransientSitemapFailure.
 *
 * The URL budget is shared fairly (S3): each file of a level may take its
 * share of what is left (left / files still to read), so a 50,000-URL
 * products file can't starve the small pages file read after it. What a
 * file leaves unused passes to the files after it and to the next level.
 * A file cut by its share counts as not read whole (skippedUrls), so the
 * URLs it may still list are never called removed.
 * Entries are compact { url, raw, lastmod, changefreq, priority, sitemapUrl }
 * objects that hold no reference to the downloaded text.
 */
async function readSitemaps(seedUrls, { sameSite, maxDocs = MAX_SITEMAP_DOCS, maxUrls = MAX_SITEMAP_URLS_PARSED, prefetched = null, guess = false } = {}) {
  const lists = [];
  const failed = [];
  const visited = new Set();
  const seen = new Set();
  let docsRead = 0;
  let skippedDocs = 0;
  const readUrls = [];    // sitemap files parsed this time (urlset or index)
  const skippedUrls = []; // sitemap files left unread (budget / depth)
  const staleDocs = [];   // S34: files a CDN served from an old cached copy
  let urlCount = 0;
  let exact = true;

  let level = [...new Set(seedUrls.filter(Boolean))];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_SITEMAP_DEPTH) { exact = false; skippedDocs += level.length; skippedUrls.push(...level); break; }
    const todo = [];
    for (const u of level) {
      if (visited.has(u)) continue;
      if (docsRead + todo.length >= maxDocs) { exact = false; skippedDocs++; skippedUrls.push(u); continue; }
      visited.add(u);
      todo.push(u);
    }
    docsRead += todo.length;

    const results = new Array(todo.length).fill(null);
    const processDoc = (u, i, fetched) => {
      if (fetched && fetched.stale) staleDocs.push({ url: u, ageSeconds: fetched.stale.ageSeconds, refreshed: fetched.stale.refreshed });
      // This file's share of the budget still left in this level.
      const docsLeft = todo.length - i;
      const share = Math.max(1, Math.floor((maxUrls - urlCount) / docsLeft));
      const kept = [];
      let cut = false;
      const take = (e) => {
        if (kept.length >= share || urlCount + kept.length >= maxUrls) { cut = true; return false; }
        let abs;
        try { const a = new URL(e.loc, fetched.finalUrl || u); a.hash = ''; abs = a.href; } catch { return true; }
        if (abs.length > MAX_URL_CHARS) return true;
        // `url` is the identity key (trailing slash stripped) used for
        // de-duplication and diffs; `raw` is the URL as the sitemap wrote
        // it, which is what gets fetched and stored (a site that serves
        // /about/ 301s /about to it).
        const norm = normalizeUrl(abs, abs);
        if (!norm || seen.has(norm) || !sameSite(norm)) return true;
        seen.add(norm);
        kept.push({ url: norm, raw: abs === norm ? norm : abs, lastmod: e.lastmod, changefreq: e.changefreq, priority: e.priority, sitemapUrl: u });
        return true;
      };
      // Downloaded text is parsed here, streaming, and stops at the share;
      // an already-parsed document (the start URL in sitemap mode) is walked.
      let doc = fetched;
      if (fetched.kind === 'text') {
        doc = { ...parseSitemapXml(fetched.text, { onEntry: take }), status: fetched.status, finalUrl: fetched.finalUrl, blockedBy: null };
      } else if (fetched.kind === 'urlset') {
        for (const e of fetched.entries) if (take(e) === false) break;
      }
      if (doc.kind === 'urlset') {
        if (cut) exact = false;
        urlCount += kept.length;
        // A file cut short by the budget was not read whole: what it no
        // longer shows us is not a removal.
        results[i] = { kind: 'urlset', entries: kept, sitemapUrl: u, cut };
      } else if (doc.kind === 'index') {
        if (doc.childrenCut) exact = false;
        results[i] = { kind: 'index', children: doc.children, finalUrl: doc.finalUrl, sitemapUrl: u };
      } else {
        results[i] = { kind: doc.kind, status: doc.status, blockedBy: doc.blockedBy, error: doc.error || null, entries: [], children: [], sitemapUrl: u };
      }
    };

    // Fetch in order, a few at a time, and apply the URL budget in that same
    // order, so an unchanged site reads the same files every crawl (a budget
    // filled in finishing order made random "removed"/"new" URLs).
    for (let c = 0; c < todo.length; c += SITEMAP_FETCH_CONCURRENCY) {
      const chunk = todo.slice(c, c + SITEMAP_FETCH_CONCURRENCY).map((u, j) => ({ u, i: c + j }));
      if (urlCount >= maxUrls) {
        exact = false;
        skippedDocs += chunk.length;
        docsRead -= chunk.length;
        skippedUrls.push(...chunk.map((c2) => c2.u));
        continue;
      }
      const docs = await Promise.all(chunk.map(({ u }) => {
        const given = prefetched && prefetched.has(u) ? prefetched.get(u) : null;
        if (!given) return fetchSitemapDoc(u);
        // A start file a CDN served stale: only the cache-busted request is
        // made, and the copy in hand is kept if it fails (S34).
        return isStaleCopy(given) ? refreshStaleDoc(given, u) : given;
      }));
      chunk.forEach(({ u, i }, j) => processDoc(u, i, docs[j]));
    }

    const childGroups = [];
    for (const r of results) {
      if (!r) continue;
      if ((r.kind === 'urlset' && !r.cut) || r.kind === 'index') readUrls.push(r.sitemapUrl);
      else if (r.kind === 'urlset' && r.cut) skippedUrls.push(r.sitemapUrl);
      if (r.kind === 'urlset') {
        lists.push({ sitemapUrl: r.sitemapUrl, entries: r.entries });
      } else if (r.kind === 'index') {
        const kids = [];
        for (const c of r.children) {
          let abs;
          try { abs = new URL(c, r.finalUrl || r.sitemapUrl).href; } catch { continue; }
          // Only same-site child sitemaps: a hostile index must not steer the
          // crawler at arbitrary third-party hosts (SSRF reflection).
          if (sameSite(abs)) kids.push(abs);
        }
        childGroups.push(kids);
      } else {
        failed.push({ url: r.sitemapUrl, status: r.status, blockedBy: r.blockedBy, kind: r.kind, error: r.error || null, guess: guess && depth === 0 });
      }
    }
    level = interleave(childGroups);
  }

  return { lists, urlCount, exact, docsRead, skippedDocs, failed, readUrls, skippedUrls, staleDocs };
}

// Round-robin merge: [a1,a2],[b1] → [a1,b1,a2]. Spreads the page cap across
// child sitemaps instead of taking the first N of the first file (S3).
function interleave(groups) {
  const out = [];
  const max = groups.reduce((m, g) => Math.max(m, g.length), 0);
  for (let i = 0; i < max; i++) {
    for (const g of groups) if (i < g.length) out.push(g[i]);
  }
  return out;
}

/**
 * Back-compat wrapper (tests and older callers): the URLs a sitemap (or index)
 * lists on `baseDomain`, in round-robin order across child sitemaps, capped at
 * `maxUrls`.
 */
async function fetchSitemapXml(sitemapUrl, baseDomain, maxUrls = 5000) {
  const read = await readSitemaps([sitemapUrl], { sameSite: (u) => isSameDomain(u, baseDomain) });
  const ordered = interleave(read.lists.map((l) => l.entries));
  return ordered.slice(0, maxUrls).map((e) => e.url);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Normalize a URL: resolve relative paths, strip fragments and trailing slashes.
 *
 * Optional 3rd/4th args enable same-domain scheme upgrade: when crawling an
 * https origin, any discovered http://samedomain URL is rewritten to https.
 * Most sites force-redirect http→https anyway, so this prevents non-canonical
 * (http) entries from polluting the output sitemap (smoking gun: github.com
 * had `http://github.com/features/ai` in results despite the seed being https).
 * Backward-compatible — call sites that pass only 2 args get the old behavior.
 */
function normalizeUrl(href, baseUrl, baseDomain = null, originScheme = null) {
  try {
    const parsed = new URL(href, baseUrl);
    parsed.hash = '';
    let pathname = parsed.pathname;
    // Strip ALL trailing slashes (preserving the root "/") so ".../a", ".../a/",
    // and ".../a//" canonicalize identically. Stripping just one left normalizeUrl
    // non-idempotent for multi-slash URLs, which caused duplicate crawl entries.
    if (pathname.length > 1) {
      pathname = pathname.replace(/\/+$/, '') || '/';
    }
    parsed.pathname = pathname;
    if (
      originScheme === 'https:' &&
      parsed.protocol === 'http:' &&
      baseDomain &&
      (parsed.hostname === baseDomain || parsed.hostname.endsWith('.' + baseDomain))
    ) {
      parsed.protocol = 'https:';
    }
    return parsed.href;
  } catch {
    return null;
  }
}

// S23: "/index.html" and "/" are the same page on almost every site. Applied to
// links found while crawling (never to URLs a sitemap lists, which are checked
// exactly as written).
const INDEX_FILE_RE = /\/(index|default)\.(html?|php|aspx?|jsp)$/i;
function collapseIndexFile(url) {
  try {
    const u = new URL(url);
    if (!INDEX_FILE_RE.test(u.pathname)) return url;
    u.pathname = u.pathname.replace(INDEX_FILE_RE, '/');
    return normalizeUrl(u.href, u.href);
  } catch {
    return url;
  }
}

function isSameDomain(url, baseDomain) {
  try {
    const parsed = new URL(url);
    return parsed.hostname === baseDomain || parsed.hostname.endsWith('.' + baseDomain);
  } catch {
    return false;
  }
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return String(url || ''); }
}

// Same page, ignoring a trailing slash and the letter case of the host.
function sameUrl(a, b) {
  const na = normalizeUrl(a, a);
  const nb = normalizeUrl(b, b);
  return !!na && na === nb;
}

// Known-infrastructure path prefixes that should never appear in a sitemap
// (CDN protection endpoints, CMS admin areas, well-known config paths).
const SKIP_PATH_PREFIXES = [
  '/cdn-cgi/',          // Cloudflare email-protection, challenges, etc.
  '/wp-admin/',         // WordPress admin
  '/wp-json/',          // WordPress REST API
  '/wp-login.php',      // WordPress login
  '/.well-known/',      // RFC 8615 metadata endpoints
  '/xmlrpc.php',        // Legacy WordPress RPC
];

function shouldSkipUrl(url) {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.toLowerCase();
    const lastDot = path.lastIndexOf('.');
    if (lastDot > path.lastIndexOf('/')) {
      const ext = path.substring(lastDot);
      if (SKIP_EXTENSIONS.has(ext)) return true;
    }
    if (parsed.protocol === 'mailto:' || parsed.protocol === 'tel:' || parsed.protocol === 'javascript:') {
      return true;
    }
    for (const prefix of SKIP_PATH_PREFIXES) {
      if (path.startsWith(prefix)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

// ─── Plain-language reasons (S4, S11) ───────────────────────────────────────

/**
 * Map any fetch/SSRF/network failure to a sentence a customer can act on.
 * Raw text such as "SSRF: DNS resolution failed: ftp" never reaches the UI.
 */
function friendlyFetchError(err, host) {
  const msg = String((err && err.message) || err || '');
  const code = String((err && err.cause && err.cause.code) || (err && err.code) || '');
  const where = host ? ` ${host}` : ' the site';
  if ((err && err.name === 'AbortError') || msg === 'timeout' || /aborted/i.test(msg)) {
    return `Timed out after ${REQUEST_TIMEOUT_MS / 1000}s`;
  }
  if (/^SSRF: (DNS resolution failed|no DNS records)/.test(msg) || code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `Could not find${where}. Check the address.`;
  }
  if (/^SSRF: (private IP|host resolves to private IP|host not allowed)/.test(msg)) {
    return 'This address points to a private network, so it cannot be crawled.';
  }
  if (/^SSRF: scheme not allowed/.test(msg)) return 'Only http and https addresses can be crawled.';
  if (/^SSRF: credentials/.test(msg)) return 'Addresses with a user name or password cannot be crawled.';
  if (/^SSRF: too many redirects/.test(msg)) return 'Too many redirects.';
  if (msg === 'Redirect address too long') return 'The redirect address is too long.';
  if (/^SSRF: invalid URL/.test(msg)) return 'This is not a valid web address.';
  if (code === 'ECONNREFUSED') return 'The server refused the connection.';
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return 'The server closed the connection.';
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') return 'Timed out connecting to the server.';
  if (/CERT|SSL|TLS|self.signed/i.test(code + ' ' + msg)) return "The site's security certificate is not valid.";
  return 'Could not connect to the server.';
}

function httpReason(status) {
  if (status === 404) return 'Not found (404)';
  if (status === 410) return 'Gone (410)';
  if (status === 401) return 'Needs a login (401)';
  if (status === 403) return 'Forbidden (403)';
  if (status === 429) return 'Too many requests (429)';
  if (status >= 500) return `Server error (${status})`;
  if (status >= 400) return `Client error (${status})`;
  return `Unexpected response (${status})`;
}

// ─── Bot protection (S5) ─────────────────────────────────────────────────────

/**
 * Name the bot-protection service behind a blocked response, or null. Only
 * 403 / 429 / 503 answers qualify (a challenge page), and header checks use
 * the vendors' specific values, so an ordinary 200 page on a Cloudflare site
 * (which also loads /cdn-cgi/challenge-platform scripts) is never "blocked".
 */
function headerOf(headers, name) {
  try {
    const v = headers && typeof headers.get === 'function' ? headers.get(name) : null;
    return v ? String(v).toLowerCase().trim() : '';
  } catch { return ''; }
}

/**
 * A challenge that vendors mark with an explicit header, whatever the status:
 * AWS WAF answers a Challenge or CAPTCHA action with 202 / 405 and
 * "x-amzn-waf-action: challenge|captcha"; Cloudflare marks its challenge
 * pages "cf-mitigated: challenge". Ordinary pages never carry these.
 */
function detectChallengeHeaders(headers) {
  const waf = headerOf(headers, 'x-amzn-waf-action');
  if (waf === 'challenge' || waf === 'captcha') return 'AWS WAF';
  if (headerOf(headers, 'cf-mitigated') === 'challenge') return 'Cloudflare';
  return null;
}

function detectBotProtection(status, headers, body) {
  const marked = detectChallengeHeaders(headers);
  if (marked) return marked;
  // Challenge pages served with a 200: Imperva's, and Sucuri's JavaScript
  // check ("You are being redirected...", a script that sets a cookie and
  // reloads). Ordinary pages behind Sucuri never carry its script variable.
  if (status >= 200 && status < 300) {
    const head = String(body || '').slice(0, 30000).toLowerCase();
    if (head.includes('request unsuccessful. incapsula incident id')) return 'Imperva';
    if (head.includes('sucuri_cloudproxy_js')) return 'Sucuri';
    return null;
  }
  if (!(status === 403 || status === 429 || status === 503)) return null;
  const h = (name) => {
    try {
      const v = headers && typeof headers.get === 'function' ? headers.get(name) : null;
      return v ? String(v).toLowerCase() : '';
    } catch { return ''; }
  };
  const text = String(body || '').slice(0, 30000).toLowerCase();
  const title = ((text.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1] || '').trim();
  if (h('cf-mitigated') === 'challenge' || title.startsWith('just a moment') || title.includes('attention required')
    || text.includes('/cdn-cgi/challenge-platform/') || text.includes('cf-browser-verification') || text.includes('cf_chl_')) {
    return 'Cloudflare';
  }
  if (h('x-datadome') === 'protected' || text.includes('captcha-delivery.com') || text.includes('datadome')) return 'DataDome';
  if (h('server').includes('akamaighost') || (title === 'access denied' && text.includes('edgesuite'))) return 'Akamai';
  if (text.includes('px-captcha') || text.includes('perimeterx') || text.includes('_pxappid')) return 'PerimeterX';
  if (/^\d+-\d+/.test(h('x-iinfo')) || text.includes('incapsula') || text.includes('imperva')) return 'Imperva';
  if (/^\d+$/.test(h('x-sucuri-id')) || text.includes('sucuri website firewall')) return 'Sucuri';
  if (status === 429) return 'rate limiting';
  return null;
}

// ─── Page fetching ───────────────────────────────────────────────────────────

/**
 * Fetch a URL with timeout. Returns { html, statusCode, contentType,
 * responseTimeMs, robotsTag, error } as before, plus:
 *   finalUrl, redirected, firstStatus (the URL's OWN status: 301 for a
 *   redirect), headers, body (text of a non-HTML XML/text answer, when
 *   `readXml` is set: used to detect a sitemap at the start URL, S1).
 */
async function fetchPage(url, { readXml = false } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const startTime = Date.now();

  try {
    const { res, finalUrl, chain } = await httpGetTracked(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': BOT_UA,
        'Accept': readXml
          ? 'text/html,application/xhtml+xml,application/xml;q=0.9,text/xml;q=0.9,*/*;q=0.8'
          : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        ...(readXml ? { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' } : {}),
      },
    });
    const responseTimeMs = Date.now() - startTime;
    const redirected = chain.length > 0;
    const firstStatus = redirected ? chain[0].status : res.status;
    const base = { statusCode: res.status, finalUrl, redirected, firstStatus, chain, headers: res.headers, responseTimeMs };

    const contentType = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
    const isHtml = contentType.includes('text/html') || contentType.includes('application/xhtml');
    if (!isHtml) {
      let body = null;
      const xmlish = /xml|text\/plain|gzip|octet-stream/i.test(contentType) || looksLikeSitemapUrl(finalUrl);
      if (readXml && xmlish) {
        try { body = await readBodyText(res); } catch { body = null; }
      } else {
        discardBody(res);
      }
      return { ...base, html: null, contentType, body };
    }

    // At most 5 MB of a page: links, title and tags are near the top.
    const html = await readTextLimited(res, MAX_HTML_BYTES);
    // QA B102: the header form of "noindex" (see robotsSaysNoindex).
    const robotsTag = ((res.headers && res.headers.get && res.headers.get('x-robots-tag')) || '').toString();
    return { ...base, html, contentType, robotsTag };
  } catch (err) {
    const responseTimeMs = Date.now() - startTime;
    if (err.name === 'AbortError') {
      return { html: null, statusCode: 0, contentType: '', responseTimeMs, error: 'timeout', errorReason: friendlyFetchError(err, hostOf(url)), redirected: false, firstStatus: 0, finalUrl: url, chain: [] };
    }
    const cause = err.cause?.message || err.cause?.code || err.message;
    return { html: null, statusCode: 0, contentType: '', responseTimeMs, error: cause, errorReason: friendlyFetchError(err, hostOf(url)), redirected: false, firstStatus: 0, finalUrl: url, chain: [] };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * QA B102: does a robots directive ("noindex, follow", "none", or an
 * X-Robots-Tag value such as "googlebot: noindex") ask search engines not to
 * index the page? Such a page is kept in the crawl (it exists, and the link
 * allowlist must know it) but is never offered as an internal-link target.
 */
// Directives whose own value follows a colon ("max-image-preview: none" is
// about image previews, not indexing). Any other "name:" is a user-agent
// prefix ("googlebot: noindex").
const VALUED_ROBOTS_DIRECTIVES = new Set(['max-snippet', 'max-image-preview', 'max-video-preview', 'unavailable_after']);
function robotsSaysNoindex(value) {
  if (typeof value !== 'string') return false;
  return value.split(',').some((part) => {
    let token = part.trim().toLowerCase();
    const colon = token.indexOf(':');
    if (colon !== -1) {
      if (VALUED_ROBOTS_DIRECTIVES.has(token.slice(0, colon).trim())) return false;
      token = token.slice(colon + 1).trim();
    }
    return token === 'noindex' || token === 'none';
  });
}

function cleanText(s, max) {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Extract internal links, title, noindex and the SEO fields the table shows
 * (S19: H1, meta description; S12/S23: rel=canonical) from HTML.
 */
function extractLinksAndTitle(html, pageUrl, baseDomain, originScheme = null) {
  const $ = cheerio.load(html);
  const title = cleanText($('title').first().text(), 500);
  let noindex = false;
  let metaDescription = '';
  $('meta[name]').each((_, el) => {
    const name = ($(el).attr('name') || '').trim().toLowerCase();
    if ((name === 'robots' || name === 'googlebot') && robotsSaysNoindex($(el).attr('content'))) noindex = true;
    if (name === 'description' && !metaDescription) metaDescription = cleanText($(el).attr('content'), 500);
  });
  const h1 = cleanText($('h1').first().text(), 300);
  let canonicalUrl = null;
  $('link[rel]').each((_, el) => {
    if (canonicalUrl) return;
    const rel = ($(el).attr('rel') || '').toLowerCase().split(/\s+/);
    const href = $(el).attr('href');
    if (rel.includes('canonical') && href && href.length <= MAX_URL_CHARS) {
      try { canonicalUrl = new URL(href.trim(), pageUrl).href; } catch { /* ignore a broken canonical */ }
    }
  });

  const links = new Set();
  const linkPairs = [];
  // Include <area href> for HTML image maps (e.g. paulgraham.com uses
  // <map><area href="..."> for its main navigation). Semantically identical
  // to <a href> — same href/rel/target attribute handling applies.
  $('a[href], area[href]').each((_, el) => {
    const href = $(el).attr('href');
    if (!href || href.length > MAX_URL_CHARS) return;

    // Honor rel="nofollow" — covers Cloudflare email-protection wrappers,
    // sponsored/ad links, and any link the site explicitly marks as not
    // indexable. Splits on whitespace because rel can have multiple tokens.
    const rel = ($(el).attr('rel') || '').toLowerCase().split(/\s+/);
    if (rel.includes('nofollow')) return;

    const normalized = normalizeUrl(href, pageUrl, baseDomain, originScheme);
    if (!normalized) return;
    if (!/^https?:$/.test(new URL(normalized).protocol)) return;
    if (!isSameDomain(normalized, baseDomain)) return;
    if (shouldSkipUrl(normalized)) return;

    const key = collapseIndexFile(normalized);
    if (links.has(key)) return;
    links.add(key);
    // The URL as linked (trailing slash kept), with the same https upgrade
    // and index-file collapse as the key: this is what gets fetched.
    let raw = key;
    try {
      const u = new URL(href.trim(), pageUrl);
      u.hash = '';
      if (originScheme === 'https:' && u.protocol === 'http:' && isSameDomain(u.href, baseDomain)) u.protocol = 'https:';
      if (INDEX_FILE_RE.test(u.pathname)) u.pathname = u.pathname.replace(INDEX_FILE_RE, '/');
      raw = u.href;
    } catch { /* keep the key */ }
    linkPairs.push({ key, raw });
  });

  return { title, links: [...links], linkPairs, noindex, h1, metaDescription, canonicalUrl };
}

/**
 * Simple async concurrency pool.
 */
async function asyncPool(concurrency, items, fn) {
  const results = [];
  const executing = new Set();

  for (const item of items) {
    const p = fn(item).then((r) => {
      executing.delete(p);
      return r;
    });
    executing.add(p);
    results.push(p);

    if (executing.size >= concurrency) {
      await Promise.race(executing);
    }
  }

  return Promise.all(results);
}

// ─── robots.txt Sitemap lines (S15) ─────────────────────────────────────────

/**
 * Split robots.txt Sitemap: values into usable URLs and broken lines. A line
 * with template markup ("{{ site.url }}/sitemap.xml"), spaces or no usable
 * address is broken: it is reported, and the default locations are tried.
 */
function classifyRobotsSitemapLines(lines, origin) {
  const valid = [];
  const invalid = [];
  for (const raw of lines || []) {
    const v = String(raw || '').trim();
    if (!v || /\{\{|\}\}|\{%|%\}|<%|%>|\$\{|\s/.test(v)) { invalid.push(v); continue; }
    try {
      const u = new URL(v, origin);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') { invalid.push(v); continue; }
      if (!valid.includes(u.href)) valid.push(u.href);
    } catch {
      invalid.push(v);
    }
  }
  return { valid, invalid };
}

// ─── Main crawl function ──────────────────────────────────────────────────────

// Emit one structured crawl metric (never throws — observability must not break a
// crawl). Every terminal produces the SAME shape via the defaults below, so an SLO
// query for pagesFound/truncated never hits a missing key on an error/deferred row.
// durationMs uses the REAL clock (latency), not the injectable logical clock.
function emitCrawlMetric(sitemap, startedAtMs, fields) {
  try {
    deps.onMetric({
      event: "sitemap.crawl",
      sitemapId: sitemap ? String(sitemap._id) : null,
      workspaceId: sitemap && sitemap.workspaceId ? String(sitemap.workspaceId) : null,
      organizationId: sitemap && sitemap.organizationId ? String(sitemap.organizationId) : null,
      durationMs: Date.now() - startedAtMs,
      status: null,
      reason: null,
      pagesFound: 0,
      newUrls: 0,
      removedUrls: 0,
      errors: 0,
      truncated: false,
      ...fields,
    });
  } catch { /* observability must never fail the crawl */ }
}

// Exponential backoff for a failed crawl. Failed crawls previously left nextCrawlAt
// in the past, so the daily cron re-crawled a permanently-broken domain every day
// forever. Back off 6h→12h→24h→48h→96h, then give up auto-retry (null — a manual
// crawl still works). Reset on success.
function backoffNextCrawl(failCount) {
  if (failCount >= 6) return null; // give up auto-retry after 6 consecutive failures
  const hours = 6 * 2 ** (failCount - 1); // 6, 12, 24, 48, 96
  return new Date(nowMs() + hours * 60 * 60 * 1000);
}

// S20: the next scheduled crawl after a run. 'manual' schedules nothing. A
// crawl the user started by hand keeps a future scheduled time (it used to push
// the weekly crawl 7 days out on every click).
function nextScheduledCrawl(sitemap, trigger, runStartMs = nowMs()) {
  const interval = SCHEDULE_MS[(sitemap && sitemap.schedule) || 'weekly'];
  if (!interval) return null;
  const existing = sitemap && sitemap.nextCrawlAt ? new Date(sitemap.nextCrawlAt).getTime() : null;
  // A failure-retry time is not the schedule: a good crawl replaces it.
  const retrying = sitemap && sitemap.crawlFailCount > 0;
  if (trigger === 'manual' && !retrying && existing && existing > nowMs()) return new Date(existing);
  return scheduledAfter(runStartMs, interval);
}

// The scheduler runs once a day at 03:00 server time (src/index.js). A next
// crawl time of "run start + 24 h" always lands a little after the next 03:00
// tick, so "daily" used to run every other day. Snap to the 03:00 tick nearest
// to start + interval (up to 12 h early), which is also the time the UI shows.
const SCHEDULE_CRON_HOUR = 3;
const SCHEDULE_EARLY_MS = 12 * 60 * 60 * 1000;
/** The first scheduler run (03:00 server time) at or after atMs. */
function nextSchedulerRun(atMs) {
  const tick = new Date(atMs);
  tick.setHours(SCHEDULE_CRON_HOUR, 0, 0, 0);
  if (tick.getTime() < atMs) tick.setDate(tick.getDate() + 1);
  return tick;
}

function scheduledAfter(baseMs, interval) {
  return nextSchedulerRun(baseMs + interval - SCHEDULE_EARLY_MS);
}

function nextCrawlAfterFailure(sitemap, failCount) {
  if ((sitemap && sitemap.schedule) === 'manual') return null;
  return backoffNextCrawl(failCount);
}

// ─── Per-organization crawl queue (S6) ──────────────────────────────────────

/** Live crawls in the org other than `exceptId` (a crawl untouched for 30 min is dead). */
// A running crawl stamps crawlHeartbeatAt every minute (crawlSite). With no
// beat for 5 minutes it is dead (crashed or redeployed instance). Docs claimed
// before heartbeats existed fall back to updatedAt and 30 minutes; a rename
// must not make a dead crawl look alive. Every claim stamps a new crawlRunId,
// and every write a run makes is fenced on it, so a run that was declared
// dead or taken over can never overwrite the newer run's state.
const DEAD_CRAWL_MS = 5 * 60 * 1000;
const HEARTBEAT_MS = 60 * 1000;
const MAX_RUN_MS = 2 * 60 * 60 * 1000; // a run still going after 2 h stops beating and is reclaimed
const STOPPED_MESSAGE = 'The crawl stopped before it finished, for example during a server update. Crawl again to retry.';

function newRunId() {
  return require('crypto').randomUUID();
}

/** Filter that matches only while this run still owns the sitemap. */
function ownFilter(sitemap) {
  return { _id: sitemap._id, crawlRunId: sitemap.crawlRunId == null ? null : sitemap.crawlRunId };
}

class LostRunError extends Error {
  constructor() { super('crawl run no longer owns the sitemap'); this.lostRun = true; }
}

function liveOr(nowAt = Date.now()) {
  return [
    { crawlHeartbeatAt: { $gte: new Date(nowAt - DEAD_CRAWL_MS) } },
    { crawlHeartbeatAt: null, updatedAt: { $gte: new Date(nowAt - STALE_CRAWL_MS) } },
  ];
}

function deadOr(nowAt = Date.now(), { legacyDead = false } = {}) {
  return [
    { crawlHeartbeatAt: { $lt: new Date(nowAt - DEAD_CRAWL_MS) } },
    { crawlHeartbeatAt: null, updatedAt: { $lt: new Date(legacyDead ? nowAt + 1000 : nowAt - STALE_CRAWL_MS) } },
  ];
}

function aliveSince() {
  return { $or: liveOr() };
}

async function countActiveCrawls(organizationId, exceptId = null) {
  const q = {
    organizationId,
    crawlStatus: 'crawling',
    ...aliveSince(),
  };
  if (exceptId) q._id = { $ne: exceptId };
  return Sitemap.countDocuments(q);
}

async function maxPagesForOrg(organizationId) {
  try {
    const { config } = await require('./tierService').getOrgTierConfig(organizationId);
    return config.maxCrawlPages ?? DEFAULT_MAX_PAGES;
  } catch {
    return DEFAULT_MAX_PAGES;
  }
}

/**
 * One "may this organization start a crawl now?" decision at a time (S6
 * retest). Counting the org's running crawls and the claim that follows used
 * to be two separate steps: two requests a few milliseconds apart could both
 * count "nothing running", both answer "Crawl started", and two crawls of one
 * org then ran at once. Every path that starts or queues a crawl (Crawl Now,
 * add, URL change, the queue drain, the scheduler) now decides under the
 * org's crawl lock, and a claim is written as 'crawling' or 'queued' in one
 * step, so it never shows "crawling" before it is decided. The crawl itself
 * runs outside the lock. Lock timings: deps.crawlLock.
 */
function withCrawlLock(organizationId, fn) {
  return withLock(`sitemap-crawl:${organizationId}`, fn, deps.crawlLock);
}

// The fields that put a claimed sitemap in the queue. An update pipeline, so
// a sitemap that was already waiting keeps its place (its first queuedAt),
// what queued it first (a Crawl Now queued behind the 03:00 run stays a manual
// crawl when the scheduler reaches it), its priority and the status it came
// from. All are cleared when a crawl starts. Every expression reads the
// document as it was before this update.
const REST_STATUSES = ['idle', 'completed', 'error', 'blocked'];
function queuedSet(trigger) {
  return [{ $set: {
    crawlStatus: 'queued',
    crawlProgress: 0,
    crawlError: null,
    crawlRunId: null,
    queuedAt: { $ifNull: ['$queuedAt', new Date(nowMs())] },
    queuedTrigger: { $ifNull: ['$queuedTrigger', { $literal: trigger }] },
    queuedPriority: { $ifNull: ['$queuedPriority', { $literal: trigger === 'schedule' ? 1 : 0 }] },
    queuedFrom: {
      $ifNull: ['$queuedFrom', {
        $cond: [{ $in: ['$crawlStatus', REST_STATUSES] }, { status: '$crawlStatus', error: '$crawlError' }, null],
      }],
    },
  } }];
}

/** The order a queue runs in: people's requests first, then oldest first. */
const QUEUE_ORDER = { queuedPriority: 1, queuedAt: 1, _id: 1 };

/**
 * S20, as the old 03:00 loop re-checked each sitemap right before crawling
 * it: a scheduled crawl that stopped being due while it waited (switched to
 * manual-only, or rescheduled to a later date) leaves the queue and gets back
 * the status and message it had. Runs under the org's crawl lock, before the
 * drain picks the next crawl.
 */
async function unqueueNoLongerDue(organizationId) {
  await Sitemap.updateMany(
    {
      organizationId,
      crawlStatus: 'queued',
      queuedTrigger: 'schedule',
      $or: [{ schedule: 'manual' }, { nextCrawlAt: null }, { nextCrawlAt: { $gt: new Date(nowMs()) } }],
    },
    [{ $set: {
      crawlStatus: {
        $cond: [
          { $in: ['$queuedFrom.status', REST_STATUSES] }, '$queuedFrom.status',
          { $cond: [{ $ifNull: ['$crawlCompletedAt', false] }, 'completed', 'idle'] },
        ],
      },
      crawlError: { $ifNull: ['$queuedFrom.error', null] },
      crawlProgress: { $cond: [{ $in: ['$queuedFrom.status', ['completed', 'blocked']] }, 100, 0] },
      queuedAt: null,
      queuedTrigger: null,
      queuedPriority: null,
      queuedFrom: null,
    } }],
  );
}

/**
 * Must this sitemap wait? Yes while another crawl of the org runs, and also
 * while another sitemap of the org is already waiting: oldest first, even in
 * the moment between a crawl's end and the drain that starts the next one.
 * `kick`: nothing runs but others wait, so a drain must be scheduled.
 */
async function mustWait(organizationId, exceptId) {
  if ((await countActiveCrawls(organizationId, exceptId)) > 0) return { busy: true, kick: false };
  const waiting = await Sitemap.exists({ organizationId, crawlStatus: 'queued', _id: { $ne: exceptId } });
  return waiting ? { busy: true, kick: true } : { busy: false, kick: false };
}

/**
 * Start the org's oldest queued crawl when no crawl is running. Decided under
 * the org's crawl lock, so two drains (or a drain and a Crawl Now) never start
 * two crawls. The crawl runs in the background; this returns once it is
 * claimed. A drain that fails tries again after deps.drainRetryMs, up to
 * DRAIN_RETRIES times: a lock whose holder died frees itself within 30 s,
 * so the queue starts then, not at the next per-minute sweep.
 */
const DRAIN_RETRIES = 3;
async function drainOrgQueue(organizationId, { attempt = 0 } = {}) {
  try {
    if (!organizationId) return null;
    const runId = newRunId();
    const next = await withCrawlLock(organizationId, async () => {
      if ((await countActiveCrawls(organizationId)) > 0) return null;
      await unqueueNoLongerDue(organizationId);
      return Sitemap.findOneAndUpdate(
        { organizationId, crawlStatus: 'queued' },
        { $set: { crawlStatus: 'crawling', crawlProgress: 0, crawlError: null, crawlHeartbeatAt: new Date(), crawlRunId: runId } },
        { sort: QUEUE_ORDER, new: false },
      );
    });
    if (!next) return null;
    const maxPages = await maxPagesForOrg(organizationId);
    crawlSite(next._id, { maxPages, trigger: next.queuedTrigger || 'manual', preClaimed: true, runId }).catch((err) => {
      console.error('[sitemap-crawler] queued crawl failed:', err.message);
    });
    return next._id;
  } catch (err) {
    console.error('[sitemap-crawler] queue drain failed:', err.message);
    if (deps.autoDrain && organizationId && attempt < DRAIN_RETRIES) {
      const t = setTimeout(() => { drainOrgQueue(organizationId, { attempt: attempt + 1 }); }, deps.drainRetryMs);
      if (typeof t.unref === 'function') t.unref();
    }
    return null;
  }
}

function scheduleQueueDrain(organizationId) {
  if (!deps.autoDrain || !organizationId) return;
  setImmediate(() => { drainOrgQueue(organizationId); });
}

/**
 * Every minute (src/index.js) and at startup: crawls whose run stopped
 * beating become 'error' with a plain message, then stalled queues advance.
 * legacyDead (startup only): crawls claimed by the old code, which never
 * beats, are dead as soon as a new instance boots.
 */
async function sweepStaleCrawls({ legacyDead = false } = {}) {
  let recovered = 0;
  try {
    const nowAt = Date.now();
    const stale = await Sitemap.find({ crawlStatus: 'crawling', $or: deadOr(nowAt, { legacyDead }) })
      .select('_id organizationId schedule nextCrawlAt crawlFailCount crawlRunId')
      .lean();
    for (const s of stale) {
      const failCount = (s.crawlFailCount || 0) + 1;
      const r = await Sitemap.updateOne(
        { _id: s._id, crawlStatus: 'crawling', crawlRunId: s.crawlRunId == null ? null : s.crawlRunId, $or: deadOr(nowAt, { legacyDead }) },
        {
          $set: {
            crawlStatus: 'error',
            crawlProgress: 0,
            crawlRunId: null,
            crawlError: STOPPED_MESSAGE,
            crawlFailCount: failCount,
            nextCrawlAt: nextCrawlAfterFailure(s, failCount),
          },
        },
      );
      if (r.modifiedCount) recovered++;
    }
    if (recovered) console.log(`[sitemap-crawler] recovered ${recovered} stopped crawl(s)`);
  } catch (err) {
    console.error('[sitemap-crawler] stale crawl sweep failed:', err.message);
  }
  await resumeQueuedCrawls();
  return recovered;
}

/** Startup / cron safety net: advance every org that has queued crawls. */
async function resumeQueuedCrawls() {
  try {
    const orgIds = await Sitemap.distinct('organizationId', { crawlStatus: 'queued' });
    for (const orgId of orgIds) await drainOrgQueue(orgId);
    return orgIds.length;
  } catch (err) {
    console.error('[sitemap-crawler] resume queued crawls failed:', err.message);
    return 0;
  }
}

/**
 * Claim a crawl for a user action (create, Crawl Now, URL change) and either
 * start it or queue it behind the org's running crawl. Never reports "started"
 * for a crawl that will not run (S6).
 *   filter: scopes the claim (must include _id; the controller adds org/workspace)
 * Returns { status: 'crawling' | 'queued' | null, sitemap }. null = not
 * claimable (already crawling or queued).
 */
async function startOrQueueCrawl(filter, { maxPages = DEFAULT_MAX_PAGES, trigger = 'manual' } = {}) {
  const head = await Sitemap.findOne(filter).select('_id organizationId').lean();
  if (!head) return { status: null, sitemap: null };
  // A 'crawling' doc whose run stopped beating is a dead crawl (crashed
  // instance): Crawl Now may take it over instead of a 409. The new run id
  // fences off any late write from the dead run.
  const claimFilter = {
    ...filter,
    $or: [
      { crawlStatus: { $in: MANUAL_CLAIMABLE_STATUSES } },
      ...deadOr().map((c) => ({ crawlStatus: 'crawling', ...c })),
    ],
  };
  const runId = newRunId();
  let decided;
  try {
    decided = await withCrawlLock(head.organizationId, async () => {
      const { busy, kick } = await mustWait(head.organizationId, head._id);
      const claimed = await Sitemap.findOneAndUpdate(
        claimFilter,
        busy
          ? queuedSet(trigger)
          : { $set: { crawlStatus: 'crawling', crawlProgress: 0, crawlError: null, crawlHeartbeatAt: new Date(), crawlRunId: runId } },
        { new: true },
      );
      return claimed ? { claimed, busy, kick } : null;
    });
  } catch (err) {
    if (!(err instanceof LockBusyError)) throw err;
    // The org's crawl decisions are jammed (a holder that died keeps the lock
    // for up to 30 s): wait in the queue. The drain and the per-minute sweep
    // start it; it is never "started" when it is not, and never dropped.
    const queued = await Sitemap.findOneAndUpdate(claimFilter, queuedSet(trigger), { new: true });
    if (!queued) return { status: null, sitemap: null };
    scheduleQueueDrain(head.organizationId);
    return { status: 'queued', sitemap: queued.toObject ? queued.toObject() : queued };
  }
  if (!decided) return { status: null, sitemap: null };
  const { claimed, busy, kick } = decided;
  const plain = claimed.toObject ? claimed.toObject() : claimed;
  // Queued behind a running crawl (which starts the next one when it ends) or
  // behind older queued ones (started by a drain now).
  if (busy) {
    if (kick) scheduleQueueDrain(head.organizationId);
    return { status: 'queued', sitemap: plain };
  }

  crawlSite(claimed._id, { maxPages, trigger, preClaimed: true, runId }).catch((err) => {
    console.error('[sitemap-crawler] crawl failed:', err.message);
  });
  return { status: 'crawling', sitemap: plain };
}

// ─── Crawl ───────────────────────────────────────────────────────────────────

/**
 * Crawl a site, or one sitemap file.
 *
 * @param {string} sitemapId - Sitemap document ID
 * @param {object} [options]
 * @param {number} [options.maxPages] - Max URLs to check (from tier config)
 * @param {'manual'|'schedule'|'initial'} [options.trigger] - what started it (S20 schedule rule, S14 notifications)
 * @returns {object|null} stats, or null when skipped / queued / failed
 */
async function crawlSite(sitemapId, {
  maxPages = DEFAULT_MAX_PAGES, trigger = 'schedule', preClaimed = false, runId = null, dueOnly = false,
} = {}) {
  const startedAtMs = Date.now(); // real-clock latency for the crawl-duration metric
  const runStartMs = nowMs(); // schedule base (test clock)

  // ── 1. Claim the crawl, or queue it (S6) ──────────────────────────────
  // startOrQueueCrawl and the queue drain claim before calling (preClaimed),
  // under the org's crawl lock. Anyone else (the cron, with ids it read
  // earlier) claims here, under the same lock: it starts only when no other
  // crawl of the org runs, and otherwise waits as 'queued' (the old code set
  // it back to 'idle', so a second crawl looked dropped). A sitemap already
  // 'crawling' is skipped: that crawl is running.
  const skip = () => {
    console.log(`[sitemap-crawler] skipping ${sitemapId}: not found or invalid state`);
    emitCrawlMetric(null, startedAtMs, { status: "skipped", reason: "not_claimable", sitemapId: String(sitemapId) });
    return null;
  };
  let sitemap;
  if (preClaimed) {
    sitemap = await Sitemap.findOne({ _id: sitemapId, crawlStatus: 'crawling', ...(runId ? { crawlRunId: runId } : {}) });
    if (!sitemap) return skip();
  } else {
    const head = await Sitemap.findById(sitemapId).select('_id organizationId').lean();
    if (!head) return skip();
    // dueOnly (the cron): the list of due sitemaps was read earlier, so check
    // again that it is still scheduled and due (switched to manual, or
    // crawled by hand since, means skip).
    const claimFilter = { _id: sitemapId, crawlStatus: { $in: CLAIMABLE_STATUSES } };
    if (dueOnly) Object.assign(claimFilter, { schedule: { $ne: 'manual' }, nextCrawlAt: { $ne: null, $lte: new Date(nowMs()) } });
    let decided;
    try {
      decided = await withCrawlLock(head.organizationId, async () => {
        const { busy, kick } = await mustWait(head.organizationId, head._id);
        const claimed = await Sitemap.findOneAndUpdate(
          claimFilter,
          busy
            ? queuedSet(trigger)
            : { $set: { crawlStatus: 'crawling', crawlProgress: 0, crawlError: null, crawlHeartbeatAt: new Date(), crawlRunId: newRunId() } },
          { new: true },
        );
        return claimed ? { claimed, busy, kick } : null;
      });
    } catch (err) {
      if (!(err instanceof LockBusyError)) throw err;
      decided = null;
      // Jammed decisions: queue it; the drain and the per-minute sweep start it.
      const queued = await Sitemap.findOneAndUpdate(claimFilter, queuedSet(trigger), { new: true });
      if (queued) {
        scheduleQueueDrain(queued.organizationId);
        return null;
      }
    }
    if (!decided) return skip();
    if (decided.busy) {
      console.log(`[sitemap-crawler] queued ${sitemapId}: another crawl of org ${head.organizationId} runs or waits`);
      emitCrawlMetric(decided.claimed, startedAtMs, { status: "queued", reason: "concurrent_org_crawl" });
      if (decided.kick) scheduleQueueDrain(head.organizationId);
      return null;
    }
    sitemap = decided.claimed;
  }

  await Sitemap.updateOne(ownFilter(sitemap), {
    $set: { lastAttemptAt: new Date(nowMs()), queuedAt: null, queuedTrigger: null, queuedPriority: null, queuedFrom: null, blockedBy: null, crawlHeartbeatAt: new Date() },
  });

  // Prove the run is alive while it works (sweepStaleCrawls reclaims a run
  // that stops beating). A run past MAX_RUN_MS stops beating on purpose.
  const beganAt = Date.now();
  const beat = setInterval(() => {
    if (Date.now() - beganAt > MAX_RUN_MS) { clearInterval(beat); return; }
    Sitemap.updateOne(ownFilter(sitemap), { $set: { crawlHeartbeatAt: new Date() } }).catch(() => {});
  }, HEARTBEAT_MS);
  if (beat.unref) beat.unref();

  try {
    return await runCrawl(sitemap, { maxPages, trigger, startedAtMs, runStartMs });
  } finally {
    clearInterval(beat);
    // Whatever the outcome, the org's next queued crawl may start now.
    scheduleQueueDrain(sitemap.organizationId);
  }
}

// The schedule may change in Settings while a crawl runs: always compute the
// next crawl from the stored values, not from the copy read at the start.
async function withFreshSchedule(sitemap) {
  try {
    const latest = await Sitemap.findById(sitemap._id).select('schedule nextCrawlAt').lean();
    return latest ? { ...(sitemap.toObject ? sitemap.toObject() : sitemap), schedule: latest.schedule, nextCrawlAt: latest.nextCrawlAt } : sitemap;
  } catch {
    return sitemap;
  }
}

// A crawl the user started by hand that fails does not move a future
// scheduled crawl (S20); a scheduled crawl that fails backs off.
function nextCrawlAfterFailedRun(fresh, failCount, trigger) {
  const existing = fresh && fresh.nextCrawlAt ? new Date(fresh.nextCrawlAt).getTime() : null;
  if (trigger !== 'schedule' && fresh && fresh.schedule !== 'manual' && existing && existing > nowMs()) return new Date(existing);
  return nextCrawlAfterFailure(fresh, failCount);
}

async function failCrawl(sitemap, { reason, metricReason, startedAtMs, clearPages = false, trigger, mode = null }) {
  const failCount = (sitemap.crawlFailCount || 0) + 1;
  const fresh = await withFreshSchedule(sitemap);
  const res = await Sitemap.updateOne(ownFilter(sitemap), {
    $set: {
      crawlStatus: 'error',
      crawlProgress: 0,
      crawlError: reason,
      crawlFailCount: failCount,
      nextCrawlAt: nextCrawlAfterFailedRun(fresh, failCount, trigger),
      crawlStats: { totalFound: 0, newUrls: 0, removedUrls: 0, unchanged: 0, errors: 1, ...(mode ? { mode } : {}) },
      ...(mode ? { sourceType: mode } : {}),
    },
  });
  if (!res.matchedCount) {
    // Deleted, or this run was declared dead and replaced: say nothing.
    console.log(`[sitemap-crawler] ${sitemap._id}: failure not saved, the run no longer owns the sitemap`);
    return null;
  }
  if (clearPages) await CrawlPage.deleteMany({ sitemapId: sitemap._id });
  console.log(`[sitemap-crawler] crawl failed for ${sitemap.label || sitemap.url}: ${reason}`);
  emitCrawlMetric(sitemap, startedAtMs, { status: "error", reason: metricReason, pagesFound: 0, errors: 1 });
  // Tell the owner when a crawl STARTS failing, not on every retry of a
  // site that stays down.
  if (!(sitemap.crawlFailCount > 0)) await notifyCrawlOutcome(sitemap, { kind: 'failed', trigger, reason });
  return null;
}

async function runCrawl(sitemap, { maxPages, trigger, startedAtMs, runStartMs = nowMs() }) {
  const sitemapId = sitemap._id;
  // Canonicalize the entered URL with the same normalizer discovered links use,
  // so 'https://example.com' and 'https://example.com/' are one page.
  const entered = normalizeUrl(sitemap.url, sitemap.url) || sitemap.url;
  const enteredHost = hostOf(entered);
  const findings = [];
  // Notes are stored in the stats and in every history entry: keep them few
  // and short, whatever a hostile site puts in its URLs.
  const note = (s) => {
    const t = String(s).length > MAX_FINDING_CHARS ? `${String(s).slice(0, MAX_FINDING_CHARS - 1)}…` : String(s);
    if (findings.length < MAX_FINDINGS && !findings.includes(t)) findings.push(t);
  };

  try {
    // robots.txt first: a site that disallows its start page is not crawled
    // at all (a sitemap file is read regardless, as search engines do).
    if (!isSitemapFilePath(entered)) {
      const { rules } = await fetchRobotsTxt(new URL(entered).origin, { fresh: true });
      const enteredRaw = (() => { try { return new URL(sitemap.url).pathname; } catch { return new URL(entered).pathname; } })();
      if (!isAllowedByRobots(new URL(entered).pathname, rules) || !isAllowedByRobots(enteredRaw, rules)) {
        return await failCrawl(sitemap, {
          reason: `robots.txt on ${enteredHost} asks crawlers not to visit this address, so we did not crawl it.`,
          metricReason: 'robots_disallowed', startedAtMs, trigger,
        });
      }
    }

    // ── 2. Fetch the entered URL (S1 sitemap detection, S8 final host) ─────
    // Fetched as entered (a site may serve /docs/ and 404 /docs); `entered`
    // (trailing slash stripped) stays the identity key.
    const enteredFetch = (() => {
      try { const u = new URL(sitemap.url); u.hash = ''; return u.href; } catch { return entered; }
    })();
    let start = await fetchPage(enteredFetch, { readXml: true });
    if (start.error) {
      console.log(`[sitemap-crawler] start URL fetch failed (${start.error}), retrying in 3s...`);
      await new Promise((r) => setTimeout(r, 3000));
      start = await fetchPage(enteredFetch, { readXml: true });
    }

    const startFinal = (!start.error && start.finalUrl) ? (normalizeUrl(start.finalUrl, start.finalUrl) || entered) : entered;
    // A sitemap is usually served as XML, but some servers label it text/html.
    let startBody = start.body
      || (start.html && /^\s*(<\?xml|<urlset|<sitemapindex)/i.test(start.html) ? start.html : null);
    // Only the kind is needed here: readSitemaps parses the entries itself,
    // streaming, within the URL budget.
    const startParsed = startBody ? parseSitemapXml(startBody, { onEntry: () => false }) : null;
    const okStart = !start.error && start.statusCode >= 200 && start.statusCode < 300;
    const isSitemapFile = okStart && !!startParsed && startParsed.kind !== 'invalid';
    // S5 in sitemap mode: a sitemap file behind bot protection is a BLOCKED
    // crawl (previous results kept, "blocked by X"), like a blocked home page.
    const startVendor = !start.error ? detectBotProtection(start.statusCode, start.headers, start.html || start.body || '') : null;
    const sitemapFileBlocked = !isSitemapFile && isSitemapFilePath(entered) && !!startVendor;
    const mode = isSitemapFile || sitemapFileBlocked ? 'sitemap' : 'site';

    // S1: an address that names a sitemap file is read as that file or the
    // crawl fails and says why. It never quietly becomes a whole-site crawl.
    if (!isSitemapFile && !sitemapFileBlocked && isSitemapFilePath(entered)) {
      const why = start.error
        ? `${(start.errorReason || 'Could not connect to the server.').replace(/\.?$/, '.')}`
        : !okStart
          ? `${httpReason(start.statusCode)}.`
          : 'It is not a sitemap file. Enter the site address instead to crawl the whole site.';
      return await failCrawl(sitemap, {
        reason: `We could not read the sitemap file ${entered}. ${why}`,
        metricReason: 'sitemap_unreadable', startedAtMs, trigger, mode: 'sitemap',
      });
    }
    const resolvedUrl = sameUrl(startFinal, entered) ? null : startFinal;
    if (resolvedUrl) {
      note(mode === 'sitemap'
        ? `${shortUrl(entered)} redirects to ${shortUrl(startFinal)}. We read the sitemap from there.`
        : `${shortUrl(entered)} redirects to ${shortUrl(startFinal)}, so we crawled ${hostOf(startFinal)}.`);
    }

    const finalHost = hostOf(startFinal);
    // Site mode: the final host without "www." and its subdomains (so
    // www.backlinko.com and backlinko.com are one site, S8). Sitemap mode:
    // the sitemap's registrable domain, because sitemaps often live on a
    // sibling host (image.example.com listing www.example.com pages).
    const siteDomain = mode === 'sitemap' ? registrableDomain(finalHost) : stripWww(finalHost);
    // A sitemap file that redirects to a CDN on another domain still lists
    // the entered site's pages: accept those too.
    const enteredSite = registrableDomain(enteredHost);
    const sameSite = mode === 'sitemap'
      ? (u) => isSameDomain(u, siteDomain) || isSameDomain(u, enteredSite)
      : (u) => isSameDomain(u, siteDomain);
    // Links are followed on the final host, its www / non-www twin and its own
    // subdomains only: entering www.example.com must not spend the page cap
    // on app.example.com or shop.example.com (sitemaps may still list them).
    const wwwTwin = finalHost.startsWith('www.') ? finalHost.slice(4) : `www.${finalHost}`;
    const linkScope = (u) => isSameDomain(u, finalHost) || hostOf(u) === wwwTwin;
    const origin = new URL(startFinal).origin;
    const originScheme = new URL(startFinal).protocol;
    console.log(`[sitemap-crawler] starting ${mode} crawl for ${sitemap.label || entered} (max ${maxPages} URLs)`);

    // ── 3. Read the sitemap(s) and robots.txt ──────────────────────────────
    let read;
    let robotsRules = [];
    if (sitemapFileBlocked) {
      read = { lists: [], urlCount: 0, exact: true, docsRead: 0, skippedDocs: 0, failed: [], readUrls: [], skippedUrls: [] };
    } else if (mode === 'sitemap') {
      // ageSeconds: a start file a CDN served from an old copy is refreshed
      // by readSitemaps (S34).
      const prefetched = new Map([[startFinal, { kind: 'text', text: startBody, status: start.statusCode, finalUrl: startFinal, ageSeconds: cachedAgeSeconds(start.headers) }]]);
      read = await readSitemaps([startFinal], { sameSite, prefetched, maxUrls: sitemapUrlBudget(maxPages) });
      // The file's text (up to 50 MB) is not needed for the rest of the crawl.
      prefetched.clear();
      startBody = null;
      start.body = null;
      start.html = null;
      const firstUrl = read.lists.find((l) => l.entries.length)?.entries[0]?.url;
      const robotsOrigin = firstUrl ? new URL(firstUrl).origin : origin;
      ({ rules: robotsRules } = await fetchRobotsTxt(robotsOrigin));
      if (read.urlCount === 0) note(`The sitemap file lists no URLs on ${stripWww(enteredHost)}.`);
    } else {
      const robots = await fetchRobotsTxt(origin, { fresh: origin !== new URL(entered).origin });
      robotsRules = robots.rules;
      // The entered URL may redirect into a disallowed path (/blog → /blog/).
      if (!start.error && start.finalUrl && !isAllowedByRobots(new URL(start.finalUrl).pathname, robotsRules)) {
        return await failCrawl(sitemap, {
          reason: `robots.txt on ${finalHost} asks crawlers not to visit this address, so we did not crawl it.`,
          metricReason: 'robots_disallowed', startedAtMs, trigger,
        });
      }
      const { valid, invalid } = classifyRobotsSitemapLines(robots.sitemapUrls, origin);
      for (const bad of invalid.slice(0, 3)) note(`robots.txt has a broken Sitemap line: "${bad.slice(0, 120)}". Search engines can't use it.`);
      const seeds = valid.slice(0, MAX_SITEMAP_SEEDS);
      const robotsRead = seeds.length ? await readSitemaps(seeds, { sameSite, maxUrls: sitemapUrlBudget(maxPages) }) : null;
      read = robotsRead;
      if (!read || read.urlCount === 0) {
        // S15: a broken or empty robots.txt sitemap must not stop discovery.
        // Try the usual locations one by one and name the one that worked.
        const fallbackTransient = [];
        for (const fbUrl of [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`].filter((u) => !seeds.includes(u))) {
          const fb = await readSitemaps([fbUrl], { sameSite, maxUrls: sitemapUrlBudget(maxPages), guess: true });
          if (fb.urlCount > 0) {
            if (seeds.length || invalid.length) note(`robots.txt did not point to a working sitemap, so we used ${fbUrl}.`);
            // The sitemaps robots.txt names could not be read THIS time: the
            // URLs only they listed are kept, not called removed, and this
            // run is no baseline for change alerts.
            const seedOutages = robotsRead ? robotsRead.failed.filter(isTransientSitemapFailure) : [];
            read = seedOutages.length ? { ...fb, failed: [...fb.failed, ...seedOutages] } : fb;
            break;
          }
          // A 404 means "no sitemap here"; a 5xx, timeout or block means we
          // could not tell this time.
          fallbackTransient.push(...fb.failed.filter(isTransientSitemapFailure));
        }
        if (!read) read = { lists: [], urlCount: 0, exact: true, docsRead: 0, skippedDocs: 0, failed: [], readUrls: [], skippedUrls: [] };
        if (read.urlCount === 0 && fallbackTransient.length) {
          read = { ...read, failed: [...read.failed, ...fallbackTransient] };
          for (const f of fallbackTransient.slice(0, 2)) {
            note(`Could not read the sitemap ${shortUrl(f.url)} this time (${f.blockedBy ? `blocked by ${f.blockedBy}` : f.status ? httpReason(f.status) : f.error || 'no answer'}). URLs it listed before are kept.`);
          }
        }
      }
      // Problems with the sitemaps robots.txt names, even when a fallback worked.
      for (const f of (robotsRead ? robotsRead.failed : []).slice(0, 3)) {
        if (f.kind === 'failed' && seeds.includes(f.url)) {
          const kept = isTransientSitemapFailure(f) ? ' URLs it listed before are kept.' : '';
          note(f.blockedBy
            ? `${f.blockedBy} blocked our crawler from reading ${shortUrl(f.url)}.${kept}`
            : `Could not read the sitemap ${shortUrl(f.url)} (${f.status ? httpReason(f.status) : f.error || 'no answer'}).${kept}`);
        } else if (f.kind === 'invalid' && seeds.includes(f.url)) {
          note(`${shortUrl(f.url)} is not a valid sitemap file.`);
        }
      }
    }
    if (!read.exact) note(`This sitemap is very large. We read ${read.docsRead} sitemap files and ${read.urlCount.toLocaleString('en-US')} URLs and skipped the rest.`);
    for (const s of (read.staleDocs || []).slice(0, 2)) {
      note(s.refreshed
        ? `The CDN in front of ${hostOf(s.url)} served a copy of ${shortUrl(s.url)} that was ${ageText(s.ageSeconds)} old, so we fetched a fresh copy and used it. Search engines may be getting the old copy too.`
        : `The CDN in front of ${hostOf(s.url)} served a copy of ${shortUrl(s.url)} that was ${ageText(s.ageSeconds)} old, and we could not get a fresher one. New URLs may be missing from this crawl.`);
    }

    // Sitemap entries in round-robin order across child sitemaps (S3).
    const sitemapOrder = [];
    const sitemapMeta = new Map(); // url → { url, raw, lastmod, changefreq, priority, sitemapUrl }
    {
      for (const e of interleave(read.lists.map((l) => l.entries))) {
        if (sitemapMeta.has(e.url)) continue;
        sitemapMeta.set(e.url, e);
        sitemapOrder.push(e);
      }
      // A sitemap of http:// URLs on an https site: the https page they
      // redirect to is the listed page (keeps "in sitemap" and lastmod).
      if (originScheme === 'https:') {
        for (const e of sitemapOrder) {
          if (!e.raw || !e.raw.startsWith('http:')) continue;
          const httpsRaw = `https:${e.raw.slice(5)}`;
          const aliasKey = normalizeUrl(httpsRaw, httpsRaw);
          if (aliasKey && !sitemapMeta.has(aliasKey)) sitemapMeta.set(aliasKey, { ...e, url: aliasKey, raw: httpsRaw, alias: true });
        }
      }
    }
    const sitemapsUsed = read.lists.map((l) => l.sitemapUrl).slice(0, 10).map((u) => shortUrl(u, 500));
    // The per-file lists are no longer needed (sitemapMeta holds the same
    // entries): let them go before the long page-checking phase.
    read.lists = null;

    // ── 4. Queue: sitemap URLs first (depth 0), then links (site mode) ────
    const visited = new Set();
    const queued = new Set();
    const queue = []; // { url, depth, inSitemap, from }
    let qi = 0;
    let robotsBlockedInSitemap = 0;
    // A crawl checks at most maxPages URLs, and each queue item it takes
    // either becomes a row or was already checked as another URL's redirect
    // target (at most maxPages of those). Entries past that reach get no
    // queue item (memory on huge sitemaps); they stay in sitemapMeta and
    // count as listed but not checked.
    const seedReach = 2 * maxPages + 2;
    const unreached = []; // references into sitemapMeta, for the "skipped" count
    for (const e of sitemapOrder) {
      if (queued.has(e.url)) continue;
      if (shouldSkipUrl(e.url)) continue;
      if (!isAllowedByRobots(new URL(e.raw || e.url).pathname, robotsRules)) { robotsBlockedInSitemap++; continue; }
      if (queue.length >= seedReach) { unreached.push(e); continue; }
      queue.push({ url: e.url, fetchUrl: e.raw || e.url, depth: 0, inSitemap: true, from: e.sitemapUrl });
      queued.add(e.url);
    }
    // Only sitemapMeta lookups are needed from here on.
    sitemapOrder.length = 0;
    if (robotsBlockedInSitemap > 0) {
      note(`${robotsBlockedInSitemap.toLocaleString('en-US')} URL${robotsBlockedInSitemap === 1 ? '' : 's'} in the sitemap ${robotsBlockedInSitemap === 1 ? 'is' : 'are'} blocked by robots.txt, so we did not check ${robotsBlockedInSitemap === 1 ? 'it' : 'them'}.`);
    }
    const seededCount = queue.length;

    const rows = [];
    const counters = { ok: 0, errors: 0, redirects: 0, blocked: 0, forbidden: 0, noindex: 0, canonicalized: 0, rateLimited: 0 };
    let blockedVendor = null;
    let startBlocked = false;
    let crawlDiag;
    if (sitemapFileBlocked) {
      // Nothing was read: a blocked crawl that keeps the previous results.
      startBlocked = true;
      counters.blocked++;
      if (startVendor === 'rate limiting') counters.rateLimited++;
      else blockedVendor = startVendor;
    }

    // item.url is the identity key; item.fetchUrl the URL as listed / linked /
    // served, which is what a row stores. item.metaKey: the sitemap entry
    // whose metadata applies (a listed http:// URL that redirects to https).
    const pushRow = (item, fields) => {
      const meta = item.inSitemap ? sitemapMeta.get(item.metaKey || item.url) : null;
      rows.push({
        url: item.fetchUrl || item.url,
        title: '',
        statusCode: null,
        depth: item.depth,
        responseTimeMs: null,
        noindex: false,
        fetchStatus: 'error',
        errorReason: null,
        redirectTo: null,
        inSitemap: !!item.inSitemap,
        discoveredFrom: item.from || null,
        canonicalUrl: null,
        canonicalized: false,
        h1: '',
        metaDescription: '',
        lastmod: meta ? meta.lastmod : null,
        changefreq: meta ? meta.changefreq : null,
        priority: meta ? meta.priority : null,
        ...fields,
      });
    };

    const enqueueLinks = (linkPairs, depth, from) => {
      if (mode !== 'site') return; // a sitemap file is checked as written, links are not followed
      for (const { key, raw } of linkPairs) {
        if (visited.has(key) || queued.has(key)) continue;
        if (!linkScope(key) && !sitemapMeta.has(key)) continue;
        if (!isAllowedByRobots(new URL(raw).pathname, robotsRules)) continue;
        const listed = sitemapMeta.get(key);
        queue.push({ url: key, fetchUrl: listed ? (listed.raw || raw) : raw, depth, inSitemap: !!listed, from });
        queued.add(key);
      }
    };

    // Record the FINAL response of a fetch as `item`'s row. Returns the row kind.
    const recordFinal = (item, r) => {
      if (r.error) {
        counters.errors++;
        pushRow(item, { statusCode: 0, responseTimeMs: r.responseTimeMs, fetchStatus: 'error', errorReason: r.errorReason || 'Could not connect to the server.' });
        return 'error';
      }
      const status = r.statusCode;
      const vendor = detectBotProtection(status, r.headers, r.html || '');
      if (vendor) {
        counters.blocked++;
        if (vendor === 'rate limiting') counters.rateLimited++;
        else if (!blockedVendor) blockedVendor = vendor;
        pushRow(item, { statusCode: status, responseTimeMs: r.responseTimeMs, fetchStatus: 'blocked', errorReason: `Blocked by bot protection (${vendor})` });
        return 'blocked';
      }
      if (!(status >= 200 && status < 300)) {
        counters.errors++;
        if (status === 403 || status === 429) counters.forbidden++;
        pushRow(item, { statusCode: status, responseTimeMs: r.responseTimeMs, fetchStatus: 'error', errorReason: httpReason(status) });
        return 'error';
      }
      if (!r.html) {
        counters.errors++;
        pushRow(item, { statusCode: status, responseTimeMs: r.responseTimeMs, fetchStatus: 'error', errorReason: `Not an HTML page (${(r.contentType || 'unknown type').split(';')[0].trim()})` });
        return 'error';
      }
      // Resolve links against the URL the page was really served at
      // (relative links on /blog/ differ from those on /blog).
      const pageUrl = r.finalUrl || item.fetchUrl || item.url;
      const info = extractLinksAndTitle(r.html, pageUrl, siteDomain, originScheme);
      const noindex = info.noindex || robotsSaysNoindex(r.robotsTag);
      const canonicalized = !!info.canonicalUrl && !sameUrl(info.canonicalUrl, pageUrl);
      counters.ok++;
      if (noindex) counters.noindex++;
      if (canonicalized) counters.canonicalized++;
      pushRow(item, {
        title: info.title,
        statusCode: status,
        responseTimeMs: r.responseTimeMs,
        noindex,
        fetchStatus: 'ok',
        canonicalUrl: info.canonicalUrl,
        canonicalized,
        h1: info.h1,
        metaDescription: info.metaDescription,
      });
      enqueueLinks(info.linkPairs, item.depth + 1, pageUrl);
      return { kind: 'ok', links: info.links };
    };

    // Record a fetch: a redirect becomes its own row (S8), and the page it
    // lands on is recorded once, from the same response.
    const recordFetch = (item, r) => {
      if (!r.error && r.redirected) {
        const target = normalizeUrl(r.finalUrl, r.finalUrl);
        // A redirect that only adds a trailing slash or changes the host's
        // letter case lands on the same page: store that page at the URL it
        // is served from (it used to be a "redirect to itself" and was lost).
        if (target === item.url && isAllowedByRobots(new URL(r.finalUrl).pathname, robotsRules)) {
          return recordFinal({ ...item, fetchUrl: r.finalUrl }, r);
        }
        counters.redirects++;
        pushRow(item, {
          statusCode: r.firstStatus,
          responseTimeMs: r.responseTimeMs,
          fetchStatus: 'redirect',
          redirectTo: r.finalUrl,
          errorReason: `Redirects to ${r.finalUrl} (${r.firstStatus})`,
        });
        if (target && sameSite(target) && !visited.has(target) && visited.size < maxPages
          && !shouldSkipUrl(target) && isAllowedByRobots(new URL(r.finalUrl).pathname, robotsRules)) {
          visited.add(target);
          queued.add(target);
          // The page a listed URL redirects to keeps that sitemap entry (a
          // sitemap of http:// URLs on an https site).
          const listedTarget = sitemapMeta.has(target);
          return recordFinal({
            url: target,
            fetchUrl: r.finalUrl,
            depth: item.depth,
            inSitemap: listedTarget || !!item.inSitemap,
            metaKey: listedTarget ? target : (item.inSitemap ? (item.metaKey || item.url) : null),
            from: item.fetchUrl || item.url,
          }, r);
        }
        return 'redirect';
      }
      return recordFinal(item, r);
    };

    // ── 5. The start page (site mode) ─────────────────────────────────────
    if (mode === 'site') {
      // The entered URL is not a row of its own when it redirects (its target
      // is), so only the final URL counts against the page cap.
      queued.add(entered);
      visited.add(startFinal);
      queued.add(startFinal);
      const startItem = {
        url: startFinal,
        fetchUrl: (!start.error && start.finalUrl) || entered,
        depth: 0,
        inSitemap: sitemapMeta.has(startFinal),
        from: sitemapMeta.get(startFinal)?.sitemapUrl || null,
      };
      const outcome = recordFinal(startItem, start);
      if (outcome === 'blocked') startBlocked = true;
      const startLinks = outcome && outcome.kind === 'ok' ? outcome.links : [];

      if (outcome && outcome.kind === 'ok') {
        const $diag = cheerio.load(start.html);
        crawlDiag = {
          htmlBytes: start.html.length,
          anchors: $diag('a[href]').length,
          areas: $diag('area[href]').length,
          sameDomainLinks: startLinks.length,
          seededCount,
        };
        if (startLinks.length < 5) console.log(`[sitemap-crawler] thin-response diag for ${finalHost}: ${JSON.stringify(crawlDiag)}`);
      }

      if (!startBlocked && seededCount === 0) {
        if (outcome && outcome.kind === 'ok' && startLinks.length === 0) {
          // The sitemap could not be read this time: say so, and keep the
          // previous results instead of wiping them.
          const outage = read.failed.find(isTransientSitemapFailure);
          if (outage) {
            return await failCrawl(sitemap, {
              reason: `We could not read the sitemap ${outage.url} this time, and the home page has no links to follow. Your previous results are kept. Try again later.`,
              metricReason: 'sitemap_unavailable', startedAtMs, trigger,
            });
          }
          // S32: a real one-page site is a valid result (1 page), not an
          // error. If an earlier crawl found more pages, a link-less home page
          // is more likely a broken or JavaScript-only render this time: keep
          // the earlier results instead of reporting every page removed.
          const earlierLive = await CrawlPage.countDocuments({
            sitemapId: sitemap._id,
            diffStatus: { $ne: 'removed' },
            fetchStatus: { $nin: ['redirect', 'error', 'blocked'] },
          });
          if (earlierLive > 1) {
            return await failCrawl(sitemap, {
              reason: 'The home page had no links to other pages this time, and we found no sitemap. Your previous results are kept. If the site now builds its links with JavaScript, add a sitemap.xml.',
              metricReason: 'no_internal_links', startedAtMs, trigger,
            });
          }
          note('We found only the home page. It has no links to other pages on this site and we found no sitemap. If the site builds its links with JavaScript, add a sitemap.xml so we can list its pages.');
        }
        if (!outcome || outcome.kind !== 'ok') {
          const row = rows[rows.length - 1];
          const why = start.error
            ? (start.errorReason || 'Could not connect to the server.')
            : (row && row.errorReason) || `HTTP ${start.statusCode}`;
          return await failCrawl(sitemap, {
            reason: `We could not crawl ${enteredHost}. ${why.replace(/\.?$/, '.')}`,
            metricReason: 'homepage_unreachable', startedAtMs, trigger,
          });
        }
      }
    } else if (!okStart) {
      // (unreachable: sitemap mode requires an OK start)
    }

    if (mode === 'sitemap' && !sitemapFileBlocked && sitemapMeta.size === 0) {
      return await failCrawl(sitemap, {
        reason: `The sitemap file lists no URLs on ${stripWww(enteredHost)}. A sitemap can only list pages of its own site.`,
        metricReason: 'empty_sitemap', startedAtMs, trigger, mode: 'sitemap',
      });
    }

    // ── 6. Check the queued URLs ───────────────────────────────────────────
    let pagesProcessed = rows.length;
    let lastProgressSave = 0;
    let maxProgress = 0;
    let stoppedEarly = false;
    while (!startBlocked && qi < queue.length && visited.size < maxPages) {
      const batchSize = Math.min(CONCURRENCY, maxPages - visited.size);
      const batch = [];
      while (batch.length < batchSize && qi < queue.length) {
        const item = queue[qi++];
        if (visited.has(item.url)) continue;
        visited.add(item.url);
        batch.push(item);
      }
      if (batch.length === 0) break;

      const fetched = await asyncPool(CONCURRENCY, batch, async (item) => {
        await new Promise((r) => setTimeout(r, deps.delayMs));
        return { item, r: await fetchPage(item.fetchUrl || item.url) };
      });
      for (const { item, r } of fetched) recordFetch(item, r);
      pagesProcessed += batch.length;

      // Stop hammering a site that blocks us: after 10 checks, if 9 in 10
      // were blocked, the rest will be too.
      if (rows.length >= 10 && (counters.blocked + counters.forbidden) >= 0.9 * rows.length) {
        stoppedEarly = true;
        break;
      }

      if (pagesProcessed - lastProgressSave >= PROGRESS_SAVE_INTERVAL) {
        lastProgressSave = pagesProcessed;
        const remaining = queue.length - qi;
        const totalEstimate = Math.min(pagesProcessed + remaining, maxPages);
        const rawProgress = Math.min(95, Math.round((pagesProcessed / Math.max(1, totalEstimate)) * 100));
        maxProgress = Math.max(rawProgress, maxProgress); // never go backwards
        const beatRes = await Sitemap.updateOne(ownFilter(sitemap), { $set: { crawlProgress: maxProgress, crawlHeartbeatAt: new Date() } });
        if (!beatRes.matchedCount) throw new LostRunError();
      }
    }

    // ── 7. Blocked? (S5) ───────────────────────────────────────────────────
    const checked = rows.length;
    const blockedShare = checked ? (counters.blocked + counters.forbidden) / checked : 0;
    const crawlBlocked = startBlocked
      || (counters.blocked >= 3 && counters.blocked >= 0.5 * checked)
      || (checked >= 5 && blockedShare >= 0.8)
      || stoppedEarly;
    const blockedBy = crawlBlocked
      ? (blockedVendor || (counters.rateLimited > 0 && counters.rateLimited >= counters.blocked - counters.rateLimited ? 'rate limiting' : 'bot protection'))
      : null;

    // ── 8. Diff vs the previous crawl ──────────────────────────────────────
    const previousPages = await CrawlPage.find(
      { sitemapId: sitemap._id, diffStatus: { $ne: 'removed' } },
    ).lean();
    // Compare on identity keys, so /about and /about/ (and rows stored before
    // this crawler kept the trailing slash) are one URL.
    const keyOf = (u) => normalizeUrl(u, u) || u;
    const previousUrls = new Set(previousPages.map((p) => keyOf(p.url)));
    const checkedUrls = new Set(rows.map((r) => keyOf(r.url)));
    // Still listed or linked but not checked this time (page cap): neither
    // checked nor removed. Only a URL found nowhere this crawl is "removed".
    const isKnown = (k) => queued.has(k) || sitemapMeta.has(k);
    // A sitemap file that could not be read this time (timeout, 5xx, block)
    // or was left unread by the size budget says nothing about the URLs it
    // listed before: keep those rows (up to the page cap), never call them
    // removed. A file that WAS read and no longer lists a URL is a removal.
    const transientFailures = read.failed.filter(isTransientSitemapFailure);
    const sitemapReadFailed = transientFailures.length > 0;
    const readDocs = new Set(read.readUrls || []);
    const unreadOk = sitemapReadFailed || !read.exact;
    let carryBudget = Math.max(0, maxPages - rows.length);

    const crawlPages = rows.map((r) => ({ ...r, diffStatus: previousUrls.has(keyOf(r.url)) ? 'unchanged' : 'new' }));
    // A blocked crawl saw almost nothing: it must not report the whole site as
    // removed. Keep the previous results it could not check, as they were.
    const carryForward = (prev) => {
      const { _id, __v, createdAt, updatedAt, sitemapId: _sid, ...kept } = prev; // eslint-disable-line no-unused-vars
      crawlPages.push({ ...kept, diffStatus: 'unchanged' });
    };
    if (crawlBlocked) {
      for (const prev of previousPages) {
        if (checkedUrls.has(keyOf(prev.url))) continue;
        carryForward(prev);
      }
    } else {
      for (const prev of previousPages) {
        const k = keyOf(prev.url);
        if (checkedUrls.has(k) || isKnown(k)) continue;
        if (unreadOk && prev.inSitemap && prev.discoveredFrom && !readDocs.has(prev.discoveredFrom)) {
          if (carryBudget > 0) { carryBudget--; carryForward(prev); }
          continue;
        }
        crawlPages.push({
          url: prev.url, title: prev.title, statusCode: null, depth: null, responseTimeMs: null,
          noindex: false, fetchStatus: null, errorReason: null, redirectTo: null, inSitemap: !!prev.inSitemap,
          discoveredFrom: null, canonicalUrl: null, canonicalized: false, h1: '', metaDescription: '',
          lastmod: null, changefreq: null, priority: null, diffStatus: 'removed',
        });
      }
    }

    let skipped = 0;
    for (let i = qi; i < queue.length; i++) if (!visited.has(queue[i].url)) skipped++;
    for (const e of unreached) if (!visited.has(e.url) && !queued.has(e.url)) skipped++;
    const truncated = !crawlBlocked && visited.size >= maxPages && skipped > 0;
    const totalDiscovered = checked + skipped;
    // The last crawl that produced results (a failed crawl overwrites
    // crawlStats but adds no history entry).
    const prevRun = (sitemap.crawlHistory || [])[0] || null;
    const prevErrors = (prevRun && prevRun.stats && prevRun.stats.errors) || 0;

    const live = crawlPages.filter((p) => p.diffStatus !== 'removed');
    const countOf = (pred) => live.filter(pred).length;
    const stats = {
      totalFound: countOf((p) => p.fetchStatus === 'ok' || (p.fetchStatus == null && p.statusCode >= 200 && p.statusCode < 300)),
      checked,
      newUrls: crawlPages.filter((p) => p.diffStatus === 'new').length,
      removedUrls: crawlPages.filter((p) => p.diffStatus === 'removed').length,
      unchanged: crawlPages.filter((p) => p.diffStatus === 'unchanged').length,
      errors: countOf((p) => p.fetchStatus === 'error' || p.fetchStatus === 'blocked'),
      redirects: countOf((p) => p.fetchStatus === 'redirect'),
      blocked: countOf((p) => p.fetchStatus === 'blocked'),
      noindex: countOf((p) => p.noindex === true),
      canonicalized: countOf((p) => p.canonicalized === true),
      truncated,
      maxPages,
      discoveredButSkipped: skipped,
      totalDiscovered,
      // A sitemap file's count is exact when it was read whole; a site crawl
      // cut by the cap may have more pages behind links it never opened.
      totalDiscoveredIsExact: read.exact && (mode === 'sitemap' || !truncated),
      sitemapUrlCount: read.urlCount,
      mode,
      sitemapsUsed,
      findings,
      // Some sitemap file could not be read this time: this run is no
      // baseline for change alerts (its sample may differ for that reason).
      partialRead: sitemapReadFailed,
      // crawlDiag is set when the start page returned HTML; otherwise the
      // schema default (all zeros) is itself the diagnostic signal.
      diag: crawlDiag,
    };

    // ── 9. Save ─────────────────────────────────────────────────────────────
    // Deleted while crawling, or this run was declared dead and replaced:
    // write nothing (no orphan rows, no alert, no overwrite of the new run).
    if (!(await Sitemap.exists(ownFilter(sitemap)))) {
      console.log(`[sitemap-crawler] ${sitemapId} was deleted or re-claimed during its crawl; results dropped`);
      return null;
    }
    const now = new Date(nowMs());
    await CrawlPage.deleteMany({ sitemapId: sitemap._id });
    const crawlPageDocs = crawlPages.map((p) => ({ sitemapId: sitemap._id, ...p, noindex: !!p.noindex }));
    if (crawlPageDocs.length > 0) {
      await CrawlPage.insertMany(crawlPageDocs, { ordered: false });
    }

    // S29: a short sample of what this run found, so a past run can be opened.
    const sampleOf = (pred) => crawlPages.filter(pred).slice(0, HISTORY_SAMPLE).map((p) => p.url);
    const historyEntry = {
      crawledAt: now,
      stats: { ...stats },
      pageCount: counters.ok,
      status: crawlBlocked ? 'blocked' : 'completed',
      newSample: sampleOf((p) => p.diffStatus === 'new'),
      removedSample: sampleOf((p) => p.diffStatus === 'removed'),
      errorSample: sampleOf((p) => p.diffStatus !== 'removed' && (p.fetchStatus === 'error' || p.fetchStatus === 'blocked')),
    };
    // S29: everything this run found, so it can be compared with any other run.
    if (await saveRunSnapshot(sitemap, now, live)) historyEntry.hasSnapshot = true;
    const newHistory = [historyEntry, ...(sitemap.crawlHistory || [])].slice(0, MAX_CRAWL_HISTORY);

    const blockedMessage = crawlBlocked
      ? (blockedBy === 'bot protection'
        ? `Bot protection on ${finalHost} blocked our crawler, so these results are incomplete. Ask the site owner to allow the SupaRankBot user agent.`
        : blockedBy === 'rate limiting'
          ? `${finalHost} limited how fast we could crawl, so these results are incomplete. Try again later.`
          : `${blockedBy} blocked our crawler on ${finalHost}, so these results are incomplete. Ask the site owner to allow the SupaRankBot user agent.`)
      : null;

    const freshSchedule = await withFreshSchedule(sitemap);
    const saved = await Sitemap.updateOne(ownFilter(sitemap), {
      $set: {
        crawlStatus: crawlBlocked ? 'blocked' : 'completed',
        crawlProgress: 100,
        crawlError: blockedMessage,
        blockedBy,
        crawlFailCount: 0,
        sourceType: mode,
        resolvedUrl,
        lastCrawlAt: now,
        nextCrawlAt: nextScheduledCrawl(freshSchedule, trigger, runStartMs),
        crawlStats: stats,
        crawlCompletedAt: now,
        approvedAt: now,
        crawlHistory: newHistory,
      },
    });
    if (!saved.matchedCount) {
      console.log(`[sitemap-crawler] ${sitemapId}: results not saved, the run no longer owns the sitemap`);
      await deleteRunSnapshots(sitemap._id, { only: now });
      return null;
    }
    // Snapshots live as long as their history entry.
    await deleteRunSnapshots(sitemap._id, { keep: newHistory.map((h) => h.crawledAt) });

    console.log(`[sitemap-crawler] ${crawlBlocked ? 'blocked' : 'completed'} ${sitemap.label || entered}: ${checked} checked, ${stats.totalFound} pages (${stats.newUrls} new, ${stats.removedUrls} removed, ${stats.errors} errors, ${stats.redirects} redirects)`);

    // Fresh pages should reach the editor/agent link inventory immediately,
    // not after the 5-minute cache TTL.
    try {
      const { invalidateLinksCache } = require('./benchmarkToContentBrief');
      invalidateLinksCache(sitemap.workspaceId);
    } catch (cacheErr) {
      console.warn('[sitemap-crawler] links cache invalidation failed:', cacheErr.message);
    }
    emitCrawlMetric(sitemap, startedAtMs, {
      status: crawlBlocked ? "blocked" : "completed", reason: crawlBlocked ? "bot_protection" : null,
      pagesFound: stats.totalFound, newUrls: stats.newUrls, removedUrls: stats.removedUrls,
      errors: stats.errors, truncated: stats.truncated,
    });

    // Change alerts compare like with like: the previous crawl must come from
    // this crawler (its stats carry `mode`). The first crawl after this
    // release stores redirects and errors as rows and re-samples large
    // sitemaps, so its "new" URLs are not news to the customer.
    // A blocked run saw almost nothing, so it is no baseline either.
    const prevComparable = !!(prevRun && prevRun.stats && prevRun.stats.mode) && prevRun.status !== 'blocked'
      && !prevRun.stats.partialRead && previousPages.length > 0 && !sitemapReadFailed;
    if (crawlBlocked) {
      // Only when it starts being blocked, not on every scheduled retry.
      if (!(prevRun && prevRun.status === 'blocked')) await notifyCrawlOutcome(sitemap, { kind: 'failed', trigger, reason: blockedMessage });
    } else if (prevComparable && (stats.newUrls > 0 || stats.removedUrls > 0 || stats.errors > prevErrors)) {
      await notifyCrawlOutcome(sitemap, { kind: 'changes', trigger, stats, rows: crawlPages });
    }
    // IndexNow (ints/SPEC.md decision 11b): same baseline rule as the alerts.
    // F3: a "new" row is new content only when the previous crawl saw the
    // whole site with the same page cap (so the same sitemap budget). After a
    // cap change, or when the previous crawl was cut by its cap or skipped
    // sitemap files, a "new" row may be an old page checked for the first
    // time: then only pages whose lastmod is later than the previous crawl go.
    if (!crawlBlocked && prevComparable) {
      const sameReach = prevRun.stats.maxPages === maxPages
        && prevRun.stats.truncated === false
        && prevRun.stats.totalDiscoveredIsExact !== false;
      notifyIndexNow(sitemap, crawlPages, previousPages, keyOf, { newIsNew: sameReach, prevCrawledAt: prevRun.crawledAt || null });
    }
    return stats;
  } catch (err) {
    if (err && err.lostRun) {
      // Declared dead (no heartbeat) or taken over by a newer run: stop
      // quietly, the newer state is not ours to overwrite.
      console.log(`[sitemap-crawler] ${sitemapId}: run stopped, it no longer owns the sitemap`);
      return null;
    }
    console.error(`[sitemap-crawler] error crawling ${sitemapId}:`, err.message);
    const failCount = (sitemap.crawlFailCount || 0) + 1;
    const freshAfterError = await withFreshSchedule(sitemap);
    const failedRes = await Sitemap.updateOne(ownFilter(sitemap), {
      $set: {
        crawlStatus: 'error',
        crawlProgress: 0,
        // S11: plain language only; the raw message stays in the log above.
        crawlError: 'The crawl stopped because of an unexpected problem on our side. Try again in a few minutes.',
        crawlFailCount: failCount,
        nextCrawlAt: nextCrawlAfterFailedRun(freshAfterError, failCount, trigger),
      },
    }).catch((e) => { console.error('[sitemap-crawler] could not save the failure:', e.message); return { matchedCount: 0 }; });
    emitCrawlMetric(sitemap, startedAtMs, { status: "error", reason: "exception", errors: 0 });
    if (!failedRes.matchedCount) return null;
    if (!(sitemap.crawlFailCount > 0)) {
      await notifyCrawlOutcome(sitemap, { kind: 'failed', trigger, reason: 'The crawl stopped because of an unexpected problem on our side.' });
    }
    return null;
  }
}

// ─── IndexNow hand-off (ints/SPEC.md decision 11b) ──────────────────────────

const INDEXNOW_MAX_URLS_PER_CRAWL = 1000;

/** True when sitemap lastmod `now` is a later moment than `before`. */
function lastmodMovedForward(now, before) {
  if (!now || !before) return false;
  const a = Date.parse(now);
  const b = Date.parse(before);
  return Number.isFinite(a) && Number.isFinite(b) && a > b;
}

/**
 * Hand the new and changed (lastmod moved forward) live pages of a finished
 * crawl to indexNowService, which checks the workspace's opt-in. At most
 * 1,000 URLs, new ones first. Fire-and-forget: never throws, never waits.
 *
 * F3: `newIsNew` false (the two crawls did not reach the same pages) sends a
 * "new" row only when its sitemap lastmod is later than `prevCrawledAt`;
 * an old, unchanged page seen for the first time is never sent.
 */
function notifyIndexNow(sitemap, crawlPages, previousPages, keyOf, { newIsNew = true, prevCrawledAt = null } = {}) {
  try {
    const before = new Map(previousPages.map((p) => [keyOf(p.url), p.lastmod || null]));
    const live = crawlPages.filter((p) => p.fetchStatus === 'ok' && !p.noindex);
    const prevAt = prevCrawledAt ? new Date(prevCrawledAt).toISOString() : null;
    const newUrls = live.filter((p) => p.diffStatus === 'new')
      .filter((p) => newIsNew || lastmodMovedForward(p.lastmod, prevAt))
      .slice(0, INDEXNOW_MAX_URLS_PER_CRAWL)
      .map((p) => p.url);
    const changedUrls = live
      .filter((p) => p.diffStatus === 'unchanged' && lastmodMovedForward(p.lastmod, before.get(keyOf(p.url))))
      .slice(0, INDEXNOW_MAX_URLS_PER_CRAWL - newUrls.length)
      .map((p) => p.url);
    if (!newUrls.length && !changedUrls.length) return;
    // Most workspaces never turn on sitemap auto-submit: one indexed lookup
    // first, and the IndexNow service (with its models) is only touched when
    // a site of this workspace asked for it.
    const IndexNowConfig = require('../models/IndexNowConfig');
    IndexNowConfig.exists({ workspaceId: sitemap.workspaceId, 'autoSubmit.sitemap': true })
      .then((hit) => (hit
        ? require('./indexNowService').onSitemapChanges({ workspaceId: sitemap.workspaceId, sitemapId: sitemap._id, newUrls, changedUrls })
        : null))
      .catch(() => {});
  } catch (err) {
    console.error('[sitemap-crawler] IndexNow hand-off failed (non-fatal):', err.message);
  }
}

// ─── Notifications (S14) ─────────────────────────────────────────────────────

function htmlEscape(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function plural(n, one, many) {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

/**
 * Tell the workspace owner what a crawl found. Never throws.
 *  - 'changes': a re-crawl found new, removed or newly broken URLs. In-app
 *    notification always; an email for scheduled crawls (the user who clicked
 *    Crawl Now is watching the page), when email is enabled.
 *  - 'failed': a scheduled crawl failed or was blocked. In-app only.
 */
async function notifyCrawlOutcome(sitemap, { kind, trigger, stats = null, rows = [], reason = '' }) {
  try {
    if (typeof deps.notify === 'function') { await deps.notify({ sitemap, kind, trigger, stats, reason }); return; }
    if (kind === 'failed' && trigger !== 'schedule') return;
    const Workspace = require('../models/Workspace');
    const ws = await Workspace.findById(sitemap.workspaceId).select('userId workspaceNumber organizationId').lean();
    if (!ws) return;
    // CRT-1 (wl-fix D1): the org owner hears about the workspace's crawls,
    // never the creator as such (a removed admin or a former owner).
    const recipient = await require('./workspaceRecipients').recipientUser(ws);
    if (!recipient) return;
    const recipientId = recipient._id;
    const name = sitemap.label || hostOf(sitemap.url);
    const link = `/workspace/${ws.workspaceNumber}/sitemap/${sitemap._id}`;
    const notificationService = require('./notificationService');

    if (kind === 'failed') {
      await notificationService.emit({ userId: recipientId, type: 'sitemap.crawl_failed', title: `Sitemap crawl failed: ${name}`, body: reason || 'Open it to see why and crawl again.', link });
      return;
    }

    const parts = [];
    if (stats.newUrls) parts.push(plural(stats.newUrls, 'new URL', 'new URLs'));
    if (stats.removedUrls) parts.push(plural(stats.removedUrls, 'removed URL', 'removed URLs'));
    if (stats.errors) parts.push(plural(stats.errors, 'broken URL', 'broken URLs'));
    const summary = parts.join(', ');
    await notificationService.emit({ userId: recipientId, type: 'sitemap.changes', title: `Sitemap changes: ${name}`, body: `${summary}. Open it to see the URLs.`, link });

    if (trigger !== 'schedule') return;
    // The email goes out on its own: a slow mail server must not hold the
    // crawl's finish (and the org's next queued crawl) back.
    sendChangeEmail(sitemap, ws, { name, summary, rows, link, recipient }).catch((err) => {
      console.error('[sitemap-crawler] change email failed (non-fatal):', err.message);
    });
  } catch (err) {
    console.error('[sitemap-crawler] notification failed (non-fatal):', err.message);
  }
}

/**
 * The scheduled-crawl change email, through the email template system
 * (trigger 'sitemap_changes'): tenant brand, editable in the email portal.
 */
async function sendChangeEmail(sitemap, ws, { name, summary, rows, link, recipient = null }) {
  const { getSettings } = require('./systemSettingsService');
  if (getSettings().emailNotificationsEnabled === false) return;
  // CRT-1: the accountable, ACTIVE user (org owner), never Workspace.userId.
  const owner = recipient || await require('./workspaceRecipients').recipientUser(ws);
  if (!owner || !owner.email || (owner.preferences && owner.preferences.emailNotifications === false)) return;

  const orgId = ws.organizationId || sitemap.organizationId || null;
  const appUrl = await require('./domainService').resolveBaseUrl(orgId);
  const list = (pred, fmt) => {
    const items = rows.filter(pred).slice(0, 10);
    return items.length
      ? `<ul style="font-size:14px;line-height:1.6;padding-left:18px;margin:0 0 16px 0;">${items.map((r) => `<li style="word-break:break-all;">${fmt(r)}</li>`).join('')}</ul>`
      : '<p style="color:#9CA3AF;font-size:14px;margin:0 0 16px 0;">None</p>';
  };
  const emailOptions = {
    to: owner.email,
    orgId,
    data: {
      userName: htmlEscape(owner.profile?.name || owner.email.split('@')[0]),
      siteName: htmlEscape(name),
      scheduleName: htmlEscape(['daily', 'weekly', 'monthly'].includes(sitemap.schedule) ? sitemap.schedule : 'scheduled'),
      summary: htmlEscape(summary),
      newList: list((r) => r.diffStatus === 'new', (r) => htmlEscape(r.url)),
      removedList: list((r) => r.diffStatus === 'removed', (r) => htmlEscape(r.url)),
      brokenList: list((r) => r.diffStatus !== 'removed' && (r.fetchStatus === 'error' || r.fetchStatus === 'blocked'), (r) => `${htmlEscape(r.url)} (${htmlEscape(r.errorReason || '')})`),
      crawlUrl: htmlEscape(appUrl + link),
    },
  };
  const { applyCustomTemplate } = require('../controllers/emailPortalController');
  await applyCustomTemplate('sitemap_changes', emailOptions, orgId);
  if (!emailOptions.subject) return; // template resolution failed: never send a shell
  const { subjectSafe } = require('../utils/htmlEscape');
  emailOptions.subject = subjectSafe(emailOptions.subject);
  const { sendEmail } = require('../utils/emailService');
  await sendEmail(emailOptions);
}

// ─── Run snapshots and comparing two runs (S29) ──────────────────────────────

const MAX_SNAPSHOT_URLS = 60000;
const gzipAsync = require('util').promisify(zlib.gzip);
const gunzipAsync = require('util').promisify(zlib.gunzip);

/** Store what a run found (non-removed rows). Never throws; false when not stored. */
async function saveRunSnapshot(sitemap, crawledAt, rows) {
  try {
    const SitemapRunSnapshot = require('../models/SitemapRunSnapshot');
    const lines = [];
    for (const p of rows) {
      if (lines.length >= MAX_SNAPSHOT_URLS) break;
      if (!p || !p.url) continue;
      lines.push(`${String(p.url).replace(/[\t\n\r]/g, ' ')}\t${p.fetchStatus || ''}\t${p.statusCode == null ? '' : p.statusCode}`);
    }
    const data = await gzipAsync(Buffer.from(lines.join('\n'), 'utf8'));
    await SitemapRunSnapshot.create({
      sitemapId: sitemap._id,
      workspaceId: sitemap.workspaceId || null,
      organizationId: sitemap.organizationId || null,
      crawledAt,
      count: lines.length,
      data,
    });
    return true;
  } catch (err) {
    console.warn('[sitemap-crawler] run snapshot not saved (non-fatal):', err.message);
    return false;
  }
}

/**
 * Delete a sitemap's run snapshots: all of them, only the one of `only`, or
 * every one whose run is not in `keep` (crawledAt dates). Never throws.
 */
async function deleteRunSnapshots(sitemapId, { only = null, keep = null } = {}) {
  try {
    const SitemapRunSnapshot = require('../models/SitemapRunSnapshot');
    const filter = { sitemapId };
    if (only) filter.crawledAt = only;
    else if (keep) filter.crawledAt = { $nin: keep.map((d) => new Date(d)) };
    await SitemapRunSnapshot.deleteMany(filter);
  } catch (err) {
    console.warn('[sitemap-crawler] run snapshot cleanup failed (non-fatal):', err.message);
  }
}

/** Map of identity key → { url, fetchStatus, statusCode } for one run, or null. */
async function loadRunSnapshot(sitemapId, crawledAt) {
  const SitemapRunSnapshot = require('../models/SitemapRunSnapshot');
  const doc = await SitemapRunSnapshot.findOne({ sitemapId, crawledAt }).lean();
  if (!doc || !doc.data) return null;
  const raw = Buffer.isBuffer(doc.data) ? doc.data : Buffer.from(doc.data.buffer || doc.data);
  const text = (await gunzipAsync(raw)).toString('utf8');
  const map = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const [url, fetchStatus, code] = line.split('\t');
    const key = normalizeUrl(url, url) || url;
    map.set(key, { url, fetchStatus: fetchStatus || null, statusCode: code === '' || code == null ? null : Number(code) });
  }
  return map;
}

/**
 * What changed between two runs (older `fromAt`, newer `toAt`): URLs found
 * only in the newer run (added), only in the older run (removed), and in both
 * with another result or status code (changed). Lists are sorted by URL and
 * capped at `limit`; totals are exact. null when a run has no snapshot.
 */
async function compareRuns(sitemapId, fromAt, toAt, { limit = 200 } = {}) {
  const [a, b] = await Promise.all([loadRunSnapshot(sitemapId, fromAt), loadRunSnapshot(sitemapId, toAt)]);
  if (!a || !b) return null;
  const added = [];
  const removed = [];
  const changed = [];
  for (const [k, now] of b) {
    const before = a.get(k);
    if (!before) added.push(now.url);
    else if (before.fetchStatus !== now.fetchStatus || before.statusCode !== now.statusCode) {
      changed.push({
        url: now.url,
        before: { fetchStatus: before.fetchStatus, statusCode: before.statusCode },
        after: { fetchStatus: now.fetchStatus, statusCode: now.statusCode },
      });
    }
  }
  for (const [k, then] of a) if (!b.has(k)) removed.push(then.url);
  const byUrl = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  added.sort(byUrl);
  removed.sort(byUrl);
  changed.sort((x, y) => byUrl(x.url, y.url));
  return {
    added: { total: added.length, urls: added.slice(0, limit) },
    removed: { total: removed.length, urls: removed.slice(0, limit) },
    changed: { total: changed.length, items: changed.slice(0, limit) },
  };
}

// ─── The 03:00 scheduler (index.js) ──────────────────────────────────────────

/**
 * Every due sitemap goes into its organization's queue, which is stored in
 * MongoDB, then each organization's queue starts: one crawl per organization
 * at a time, organizations side by side. The old loop crawled an org's due
 * sitemaps one by one in memory, so a deploy or restart in the middle left
 * the rest for the next night; a queued sitemap is resumed at boot by
 * sweepStaleCrawls. Returns { due, queued, orgs }.
 */
async function runScheduledCrawls() {
  const due = await Sitemap.find({
    crawlStatus: { $in: ['idle', 'completed', 'error', 'blocked'] },
    schedule: { $ne: 'manual' }, // S20: manual-only sitemaps never auto-crawl
    nextCrawlAt: { $ne: null, $lte: new Date(nowMs()) },
  }).select('_id organizationId').lean();
  const orgs = new Map();
  let queued = 0;
  for (const s of due) {
    try {
      // Queueing starts nothing, so it needs no lock: the drain decides.
      // Re-checked here: it may have been crawled by hand or switched to
      // manual since the list was read.
      const q = await Sitemap.findOneAndUpdate(
        {
          _id: s._id,
          crawlStatus: { $in: ['idle', 'completed', 'error', 'blocked'] },
          schedule: { $ne: 'manual' },
          nextCrawlAt: { $ne: null, $lte: new Date(nowMs()) },
        },
        queuedSet('schedule'),
        { new: true },
      );
      if (q) { queued++; orgs.set(String(q.organizationId), q.organizationId); }
    } catch (err) {
      console.error(`[sitemap-crawler] could not queue scheduled crawl ${s._id}:`, err.message);
    }
  }
  for (const orgId of orgs.values()) await drainOrgQueue(orgId);
  if (due.length) console.log(`[sitemap-crawler] scheduler: ${due.length} due, ${queued} queued across ${orgs.size} organization(s)`);
  return { due: due.length, queued, orgs: orgs.size };
}

// ─── Export (S2, S3, S12, S13) ───────────────────────────────────────────────

/** A page that belongs in an XML sitemap: a live, indexable, self-canonical page. */
function isExportablePage(p) {
  if (p.diffStatus === 'removed') return false;
  if (p.fetchStatus && p.fetchStatus !== 'ok') return false;
  if (p.statusCode != null && !(p.statusCode >= 200 && p.statusCode < 300)) return false;
  if (p.noindex) return false;
  if (p.canonicalized) return false;
  return true;
}

/**
 * Build sitemap XML. Writes only the metadata the source sitemap had (S2):
 * no invented lastmod, changefreq or priority. `note` becomes an XML comment
 * (used to say an export is partial, S3).
 */
function generateSitemapXml(pages, { note = null } = {}) {
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  if (note) xml += `<!-- ${String(note).replace(/--/g, '-')} -->\n`;
  xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';

  for (const page of pages) {
    xml += '<url>\n';
    xml += `<loc>${escapeXml(page.url)}</loc>\n`;
    if (page.lastmod) xml += `<lastmod>${escapeXml(String(page.lastmod))}</lastmod>\n`;
    if (page.changefreq) xml += `<changefreq>${escapeXml(String(page.changefreq))}</changefreq>\n`;
    if (page.priority != null && Number.isFinite(Number(page.priority))) xml += `<priority>${Number(page.priority)}</priority>\n`;
    xml += '</url>\n';
  }

  xml += '</urlset>\n';
  return xml;
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const CSV_COLUMNS = [
  ['url', 'URL'], ['diffStatus', 'Change'], ['statusCode', 'HTTP status'], ['fetchStatus', 'Result'],
  ['errorReason', 'Reason'], ['redirectTo', 'Redirects to'], ['inSitemap', 'In sitemap'],
  ['discoveredFrom', 'Found on'], ['depth', 'Depth'], ['responseTimeMs', 'Response time (ms)'],
  ['title', 'Title'], ['h1', 'H1'], ['metaDescription', 'Meta description'], ['noindex', 'Noindex'],
  ['canonicalUrl', 'Canonical URL'], ['canonicalized', 'Canonical points elsewhere'],
  ['lastmod', 'Lastmod (sitemap)'], ['changefreq', 'Changefreq (sitemap)'], ['priority', 'Priority (sitemap)'],
];

function csvCell(v) {
  if (v == null) return '';
  let s = typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v);
  // Spreadsheet formula injection guard: a cell starting with = + - @ runs as a formula.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Every row, every column (S13). */
function generateCsv(pages) {
  const lines = [CSV_COLUMNS.map(([, h]) => h).join(',')];
  for (const p of pages) lines.push(CSV_COLUMNS.map(([k]) => csvCell(p[k])).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

// ─── Add / edit helpers (S9, S10) ────────────────────────────────────────────

/** Throws (SSRF-guard message) unless the URL may be crawled. Uses the crawler's DNS seam. */
async function assertCrawlableUrl(url) {
  await assertUrlAllowed(url, { resolver: deps.resolver });
}

/**
 * Where the URL ends up after redirects, or null when it can't be reached in
 * time. Used when a sitemap is added, so www / http variants of a tracked site
 * are caught as duplicates (S10).
 */
async function resolveFinalUrl(url, { timeoutMs = 6000 } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const { res, finalUrl } = await httpGetTracked(url, {
      signal: controller.signal,
      headers: { 'User-Agent': BOT_UA, 'Accept': 'text/html,application/xml;q=0.9,*/*;q=0.8' },
    });
    try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* ignore */ }
    return finalUrl;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// ─── Test seams ─────────────────────────────────────────────────────────────
// No effect on production behavior — these exist so crawlSite() and the fetchers
// can be driven hermetically and so caches don't leak across cases. Plan §0.

/** Override injectable deps for a test. Accepts any subset of
 *  { fetchImpl, dispatcher, resolver, now, delayMs, onMetric, autoDrain, notify }. Pair with __resetTestDeps(). */
function __setTestDeps(overrides = {}) {
  deps = { ...deps, ...overrides };
}

/** Restore every injectable dep to its real default. */
function __resetTestDeps() {
  deps = { ...defaultDeps };
}

/** Clear module-global caches so state doesn't leak between tests. Resets this
 *  module's robots cache and the downstream link/page inventory caches. */
function __resetCaches() {
  robotsCache.clear();
  try {
    require('./benchmarkToContentBrief').__resetCaches();
  } catch { /* downstream reset is best-effort */ }
}

module.exports = {
  crawlSite,
  startOrQueueCrawl,
  drainOrgQueue,
  resumeQueuedCrawls,
  sweepStaleCrawls,
  runScheduledCrawls,
  compareRuns,
  deleteRunSnapshots,
  scheduledAfter,
  nextSchedulerRun,
  generateSitemapXml,
  generateCsv,
  isExportablePage,
  friendlyFetchError,
  assertCrawlableUrl,
  resolveFinalUrl,
  looksLikeSitemapUrl,
  isSitemapFilePath,
  stripWww,
  registrableDomain,
  BOT_UA,
  SCHEDULE_MS,
  // Exposed for unit testing. Not intended for external use.
  _internals: {
    normalizeUrl, shouldSkipUrl, extractLinksAndTitle, isSameDomain, robotsSaysNoindex,
    parseRobotsTxt, isAllowedByRobots, parseSitemapXml, readSitemaps, interleave,
    classifyRobotsSitemapLines, detectBotProtection, collapseIndexFile, nextScheduledCrawl,
    fetchRobotsTxt, fetchSitemapXml, fetchPage, httpGet, httpGetTracked, resolveHost, nowMs,
    backoffNextCrawl, countActiveCrawls, MAX_SITEMAP_DOCS, MAX_SITEMAP_DEPTH, MAX_SITEMAP_SEEDS,
    readBodyLimited, readBodyText, gunzipLimited, isTransientSitemapFailure, detectChallengeHeaders,
    sitemapUrlBudget, MAX_SITEMAP_BYTES, MAX_HTML_BYTES, MAX_ROBOTS_BYTES, MAX_INDEX_CHILDREN, MAX_URL_CHARS,
    notifyIndexNow, lastmodMovedForward,
  },
  __setTestDeps,
  __resetTestDeps,
  __resetCaches,
};
