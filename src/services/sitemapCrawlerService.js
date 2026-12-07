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
// Sitemap reading budget, per crawl (was per seed). Bounds a hostile or huge
// sitemapindex: at most this many sitemap documents are fetched per crawl.
const MAX_SITEMAP_DOCS = 50;
const MAX_SITEMAP_DEPTH = 5;  // cap nested sitemapindex recursion depth
const MAX_SITEMAP_SEEDS = 10; // cap seed sitemaps per crawl (robots may list many Sitemap: lines)
// S3: to say "100 of N" and to sample across child sitemaps, child sitemaps are
// read past the page cap, up to this many listed URLs (then the count is a
// lower bound and the UI says "at least").
const MAX_SITEMAP_URLS_PARSED = 200000;
// Scaled to the plan: a 100-page crawl reads up to 50,000 listed URLs (enough
// to say "100 of 50,000+"), a 1,000-page crawl up to 200,000.
function sitemapUrlBudget(maxPages) {
  return Math.min(MAX_SITEMAP_URLS_PARSED, Math.max(50000, (maxPages || 0) * 200));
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
  // S14: change / failure notifications. Overridable so tests can observe them.
  notify: null,
};
let deps = { ...defaultDeps };

// Single network egress point. All fetches in this module go through here so a test
// can intercept every request via deps.fetchImpl, and the dispatcher-injection lives
// in exactly one place instead of being copy-pasted across the three fetchers.
const MAX_REDIRECTS = 5;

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
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    const res = await httpGet(`${origin}/robots.txt`, {
      signal: controller.signal,
      headers: { 'User-Agent': BOT_UA },
    });
    clearTimeout(timeout);

    if (res.ok) {
      const text = await res.text();
      const parsed = parseRobotsTxt(text);
      rules = parsed.rules;
      sitemapUrls = parsed.sitemapUrls;
    }
  } catch {
    // robots.txt unreachable → allow everything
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

// The text of the first <name> element in `block`. Unprefixed first, so an
// <image:loc> inside a <url> never wins over the page's own <loc>.
function tagValue(block, name) {
  const plain = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}\\s*>`, 'i').exec(block);
  if (plain) return decodeXmlText(plain[1]);
  const prefixed = new RegExp(`<[\\w-]+:${name}\\b[^>]*>([\\s\\S]*?)</[\\w-]+:${name}\\s*>`, 'i').exec(block);
  return prefixed ? decodeXmlText(prefixed[1]) : null;
}

// Split `text` into the blocks that start at each <name ...> opening tag. Each
// block ends at its closing tag, the next opening tag, or the end of the text,
// so an unclosed final element still yields its <loc>.
function elementBlocks(text, name) {
  const open = new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>`, 'gi');
  const close = new RegExp(`</(?:[\\w-]+:)?${name}\\s*>`, 'i');
  const starts = [];
  let m;
  while ((m = open.exec(text)) !== null) starts.push(m.index);
  return starts.map((start, i) => {
    const chunk = text.slice(start, i + 1 < starts.length ? starts[i + 1] : text.length);
    const end = chunk.search(close);
    return end === -1 ? chunk : chunk.slice(0, end);
  });
}

const CHANGEFREQS = new Set(['always', 'hourly', 'daily', 'weekly', 'monthly', 'yearly', 'never']);

/**
 * Parse a sitemap document. Returns { kind: 'index', children } for a
 * <sitemapindex>, { kind: 'urlset', entries } for a <urlset> (each entry keeps
 * the sitemap's own lastmod / changefreq / priority, null when absent: S2), or
 * { kind: 'invalid' } for anything else (HTML, JSON, an empty body).
 * Regex-based so a 50,000-URL file parses fast without building a DOM.
 */
function parseSitemapXml(text) {
  const body = String(text || '');
  if (/<(?:[\w-]+:)?sitemapindex\b/i.test(body)) {
    const children = elementBlocks(body, 'sitemap').map((b) => tagValue(b, 'loc')).filter(Boolean);
    return { kind: 'index', children, entries: [] };
  }
  if (/<(?:[\w-]+:)?urlset\b/i.test(body)) {
    const entries = [];
    for (const b of elementBlocks(body, 'url')) {
      const loc = tagValue(b, 'loc');
      if (!loc) continue;
      const lastmodRaw = tagValue(b, 'lastmod');
      const changefreqRaw = (tagValue(b, 'changefreq') || '').toLowerCase();
      const priorityRaw = tagValue(b, 'priority');
      const priorityNum = priorityRaw == null || priorityRaw === '' ? NaN : Number(priorityRaw);
      entries.push({
        loc,
        lastmod: lastmodRaw ? lastmodRaw.slice(0, 40) : null,
        changefreq: CHANGEFREQS.has(changefreqRaw) ? changefreqRaw : null,
        priority: Number.isFinite(priorityNum) && priorityNum >= 0 && priorityNum <= 1 ? priorityNum : null,
      });
    }
    return { kind: 'urlset', children: [], entries };
  }
  return { kind: 'invalid', children: [], entries: [] };
}

// Read a response body as text, transparently un-gzipping a raw .xml.gz file
// (a server that sends Content-Encoding: gzip is already decoded by fetch).
async function readBodyText(res, maxBytes = MAX_SITEMAP_BYTES) {
  if (res && typeof res.arrayBuffer === 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      return zlib.gunzipSync(buf, { maxOutputLength: maxBytes }).toString('utf8');
    }
    return buf.subarray(0, maxBytes).toString('utf8');
  }
  const t = await res.text();
  return typeof t === 'string' ? t.slice(0, maxBytes) : '';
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

// Could not tell this time (network, timeout, 5xx, bot block). A 404 or an
// invalid file is a real answer.
function isTransientSitemapFailure(f) {
  return !!f && f.kind === 'failed' && (!f.status || f.status >= 500 || !!f.blockedBy);
}

/** Fetch and parse one sitemap document. Never throws. */
async function fetchSitemapDoc(url) {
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
      try { sample = (await res.text()).slice(0, 30000); } catch { /* ignore */ }
      return { kind: 'failed', children: [], entries: [], status, finalUrl, blockedBy: detectBotProtection(status, res.headers, sample) };
    }
    const text = await readBodyText(res);
    const parsed = parseSitemapXml(text);
    return { ...parsed, status, finalUrl, blockedBy: null };
  } catch (err) {
    return { kind: 'failed', children: [], entries: [], status: 0, finalUrl: url, blockedBy: null, error: friendlyFetchError(err, hostOf(url)) };
  } finally {
    clearTimeout(timeout);
  }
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
 * sitemap mode), so it is not fetched twice.
 */
async function readSitemaps(seedUrls, { sameSite, maxDocs = MAX_SITEMAP_DOCS, maxUrls = MAX_SITEMAP_URLS_PARSED, prefetched = null } = {}) {
  const lists = [];
  const failed = [];
  const visited = new Set();
  const seen = new Set();
  let docsRead = 0;
  let skippedDocs = 0;
  const readUrls = [];    // sitemap files parsed this time (urlset or index)
  const skippedUrls = []; // sitemap files left unread (budget / depth)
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
    const processDoc = (u, i, doc) => {
      if (doc.kind === 'urlset') {
        const kept = [];
        let cut = false;
        for (const e of doc.entries) {
          if (urlCount + kept.length >= maxUrls) { exact = false; cut = true; break; }
          let abs;
          try { const a = new URL(e.loc, doc.finalUrl || u); a.hash = ''; abs = a.href; } catch { continue; }
          // `url` is the identity key (trailing slash stripped) used for
          // de-duplication and diffs; `raw` is the URL as the sitemap wrote
          // it, which is what gets fetched and stored (a site that serves
          // /about/ 301s /about to it).
          const norm = normalizeUrl(abs, abs);
          if (!norm || seen.has(norm) || !sameSite(norm)) continue;
          seen.add(norm);
          kept.push({ ...e, url: norm, raw: abs });
        }
        urlCount += kept.length;
        // A file cut short by the budget was not read whole: what it no
        // longer shows us is not a removal.
        results[i] = { ...doc, entries: kept, sitemapUrl: u, cut };
      } else {
        results[i] = { ...doc, sitemapUrl: u };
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
      const docs = await Promise.all(chunk.map(({ u }) => (prefetched && prefetched.has(u) ? prefetched.get(u) : fetchSitemapDoc(u))));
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
        failed.push({ url: r.sitemapUrl, status: r.status, blockedBy: r.blockedBy, kind: r.kind, error: r.error || null });
      }
    }
    level = interleave(childGroups);
  }

  return { lists, urlCount, exact, docsRead, skippedDocs, failed, readUrls, skippedUrls };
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
function detectBotProtection(status, headers, body) {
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
      }
      return { ...base, html: null, contentType, body };
    }

    const html = await res.text();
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
    if (rel.includes('canonical') && href) {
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
    if (!href) return;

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
 * Start the org's oldest queued crawl when no crawl is running. The claim is a
 * conditional update, so two drains never start the same crawl. The crawl runs
 * in the background; this returns once it is claimed.
 */
async function drainOrgQueue(organizationId) {
  try {
    if (!organizationId) return null;
    if ((await countActiveCrawls(organizationId)) > 0) return null;
    const runId = newRunId();
    const next = await Sitemap.findOneAndUpdate(
      { organizationId, crawlStatus: 'queued' },
      { $set: { crawlStatus: 'crawling', crawlProgress: 0, crawlError: null, crawlHeartbeatAt: new Date(), crawlRunId: runId } },
      { sort: { queuedAt: 1, _id: 1 }, new: false },
    );
    if (!next) return null;
    const maxPages = await maxPagesForOrg(organizationId);
    crawlSite(next._id, { maxPages, trigger: next.queuedTrigger || 'manual', preClaimed: true, runId }).catch((err) => {
      console.error('[sitemap-crawler] queued crawl failed:', err.message);
    });
    return next._id;
  } catch (err) {
    console.error('[sitemap-crawler] queue drain failed:', err.message);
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
  // A 'crawling' doc whose run stopped beating is a dead crawl (crashed
  // instance): Crawl Now may take it over instead of a 409. The new run id
  // fences off any late write from the dead run.
  const runId = newRunId();
  const claimed = await Sitemap.findOneAndUpdate(
    {
      ...filter,
      $or: [
        { crawlStatus: { $in: MANUAL_CLAIMABLE_STATUSES } },
        ...deadOr().map((c) => ({ crawlStatus: 'crawling', ...c })),
      ],
    },
    { $set: { crawlStatus: 'crawling', crawlProgress: 0, crawlError: null, crawlHeartbeatAt: new Date(), crawlRunId: runId } },
    { new: true },
  );
  if (!claimed) return { status: null, sitemap: null };

  if ((await countActiveCrawls(claimed.organizationId, claimed._id)) > 0) {
    await Sitemap.updateOne(
      { _id: claimed._id, crawlStatus: 'crawling', crawlRunId: runId },
      { $set: { crawlStatus: 'queued', queuedAt: new Date(nowMs()), queuedTrigger: trigger, crawlProgress: 0, crawlRunId: null } },
    );
    // Two requests can claim at once and each queue behind the other: when
    // nothing is running any more, start the oldest queued one now.
    await drainOrgQueue(claimed.organizationId);
    const fresh = await Sitemap.findById(claimed._id).lean();
    return { status: fresh ? fresh.crawlStatus : 'queued', sitemap: fresh };
  }

  crawlSite(claimed._id, { maxPages, trigger, preClaimed: true, runId }).catch((err) => {
    console.error('[sitemap-crawler] crawl failed:', err.message);
  });
  return { status: 'crawling', sitemap: claimed.toObject ? claimed.toObject() : claimed };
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

  // ── 1. Atomic guard: claim the crawl ──────────────────────────────────
  // dueOnly (the cron): the list of due sitemaps was read earlier, so check
  // again that it is still scheduled and due (switched to manual, or crawled
  // by hand since, means skip).
  const claimFilter = { _id: sitemapId, crawlStatus: { $in: CLAIMABLE_STATUSES } };
  if (dueOnly) Object.assign(claimFilter, { schedule: { $ne: 'manual' }, nextCrawlAt: { $ne: null, $lte: new Date(nowMs()) } });
  let sitemap = await Sitemap.findOneAndUpdate(
    claimFilter,
    { $set: { crawlStatus: 'crawling', crawlProgress: 0, crawlError: null, crawlHeartbeatAt: new Date(), crawlRunId: newRunId() } },
    { new: true },
  );

  if (!sitemap) {
    // startOrQueueCrawl / the queue drain claim before calling (preClaimed).
    // Anyone else (the cron, with ids it read earlier) finding it 'crawling'
    // must skip: that crawl is already running.
    sitemap = preClaimed
      ? await Sitemap.findOne({ _id: sitemapId, crawlStatus: 'crawling', ...(runId ? { crawlRunId: runId } : {}) })
      : null;
    if (!sitemap) {
      console.log(`[sitemap-crawler] skipping ${sitemapId}: not found or invalid state`);
      emitCrawlMetric(null, startedAtMs, { status: "skipped", reason: "not_claimable", sitemapId: String(sitemapId) });
      return null;
    }
  }

  // ── 1b. One crawl per org at a time: wait in the queue (S6) ───────────
  // The old code released the claim to 'idle' and relied on the daily 3 AM
  // cron, so a second crawl looked dropped. Now it waits as 'queued' and the
  // running crawl starts it when it ends.
  if ((await countActiveCrawls(sitemap.organizationId, sitemap._id)) > 0) {
    await Sitemap.updateOne({ ...ownFilter(sitemap), crawlStatus: 'crawling' }, {
      $set: {
        crawlStatus: 'queued',
        crawlProgress: 0,
        crawlError: null,
        crawlRunId: null,
        queuedAt: sitemap.queuedAt || new Date(nowMs()),
        queuedTrigger: trigger,
      },
    });
    console.log(`[sitemap-crawler] queued ${sitemapId}: another crawl running for org ${sitemap.organizationId}`);
    emitCrawlMetric(sitemap, startedAtMs, { status: "queued", reason: "concurrent_org_crawl" });
    scheduleQueueDrain(sitemap.organizationId); // the running one may have just ended
    return null;
  }

  await Sitemap.updateOne(ownFilter(sitemap), {
    $set: { lastAttemptAt: new Date(nowMs()), queuedAt: null, queuedTrigger: null, blockedBy: null, crawlHeartbeatAt: new Date() },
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
  const note = (s) => { if (findings.length < 12 && !findings.includes(s)) findings.push(s); };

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
    let start = await fetchPage(entered, { readXml: true });
    if (start.error) {
      console.log(`[sitemap-crawler] start URL fetch failed (${start.error}), retrying in 3s...`);
      await new Promise((r) => setTimeout(r, 3000));
      start = await fetchPage(entered, { readXml: true });
    }

    const startFinal = (!start.error && start.finalUrl) ? (normalizeUrl(start.finalUrl, start.finalUrl) || entered) : entered;
    // A sitemap is usually served as XML, but some servers label it text/html.
    const startBody = start.body
      || (start.html && /^\s*(<\?xml|<urlset|<sitemapindex)/i.test(start.html) ? start.html : null);
    const startParsed = startBody ? parseSitemapXml(startBody) : null;
    const okStart = !start.error && start.statusCode >= 200 && start.statusCode < 300;
    const isSitemapFile = okStart && !!startParsed && startParsed.kind !== 'invalid';
    const mode = isSitemapFile ? 'sitemap' : 'site';

    // S1: an address that names a sitemap file is read as that file or the
    // crawl fails and says why. It never quietly becomes a whole-site crawl.
    if (!isSitemapFile && isSitemapFilePath(entered)) {
      const vendor = !start.error ? detectBotProtection(start.statusCode, start.headers, start.html || '') : null;
      const why = start.error
        ? `${(start.errorReason || 'Could not connect to the server.').replace(/\.?$/, '.')}`
        : vendor
          ? `${vendor} blocked our crawler.`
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
        ? `${entered} redirects to ${startFinal}. We read the sitemap from there.`
        : `${entered} redirects to ${startFinal}, so we crawled ${hostOf(startFinal)}.`);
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
    if (mode === 'sitemap') {
      const prefetched = new Map([[startFinal, { ...startParsed, status: start.statusCode, finalUrl: startFinal }]]);
      read = await readSitemaps([startFinal], { sameSite, prefetched, maxUrls: sitemapUrlBudget(maxPages) });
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
          const fb = await readSitemaps([fbUrl], { sameSite, maxUrls: sitemapUrlBudget(maxPages) });
          if (fb.urlCount > 0) {
            if (seeds.length || invalid.length) note(`robots.txt did not point to a working sitemap, so we used ${fbUrl}.`);
            read = fb;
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
            note(`Could not read the sitemap ${f.url} this time (${f.blockedBy ? `blocked by ${f.blockedBy}` : f.status ? httpReason(f.status) : f.error || 'no answer'}). URLs it listed before are kept.`);
          }
        }
      }
      // Problems with the sitemaps robots.txt names, even when a fallback worked.
      for (const f of (robotsRead ? robotsRead.failed : []).slice(0, 3)) {
        if (f.kind === 'failed' && seeds.includes(f.url)) {
          note(f.blockedBy
            ? `${f.blockedBy} blocked our crawler from reading ${f.url}.`
            : `Could not read the sitemap ${f.url} (${f.status ? httpReason(f.status) : f.error || 'no answer'}).`);
        } else if (f.kind === 'invalid' && seeds.includes(f.url)) {
          note(`${f.url} is not a valid sitemap file.`);
        }
      }
    }
    if (!read.exact) note(`This sitemap is very large. We read ${read.docsRead} sitemap files and ${read.urlCount.toLocaleString('en-US')} URLs and skipped the rest.`);

    // Sitemap entries in round-robin order across child sitemaps (S3).
    const sitemapOrder = [];
    const sitemapMeta = new Map(); // url → { lastmod, changefreq, priority, sitemapUrl }
    {
      const perList = read.lists.map((l) => l.entries.map((e) => ({ ...e, sitemapUrl: l.sitemapUrl })));
      for (const e of interleave(perList)) {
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
    const sitemapsUsed = read.lists.map((l) => l.sitemapUrl).slice(0, 10);

    // ── 4. Queue: sitemap URLs first (depth 0), then links (site mode) ────
    const visited = new Set();
    const queued = new Set();
    const queue = []; // { url, depth, inSitemap, from }
    let qi = 0;
    let robotsBlockedInSitemap = 0;
    for (const e of sitemapOrder) {
      if (queued.has(e.url)) continue;
      if (shouldSkipUrl(e.url)) continue;
      if (!isAllowedByRobots(new URL(e.raw || e.url).pathname, robotsRules)) { robotsBlockedInSitemap++; continue; }
      queue.push({ url: e.url, fetchUrl: e.raw || e.url, depth: 0, inSitemap: true, from: e.sitemapUrl });
      queued.add(e.url);
    }
    if (robotsBlockedInSitemap > 0) {
      note(`${robotsBlockedInSitemap.toLocaleString('en-US')} URL${robotsBlockedInSitemap === 1 ? '' : 's'} in the sitemap ${robotsBlockedInSitemap === 1 ? 'is' : 'are'} blocked by robots.txt, so we did not check ${robotsBlockedInSitemap === 1 ? 'it' : 'them'}.`);
    }
    const seededCount = queue.length;

    const rows = [];
    const counters = { ok: 0, errors: 0, redirects: 0, blocked: 0, forbidden: 0, noindex: 0, canonicalized: 0, rateLimited: 0 };
    let blockedVendor = null;
    let startBlocked = false;
    let crawlDiag;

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

    if (mode === 'sitemap' && sitemapOrder.length === 0) {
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
    const knownUrls = new Set([...queued, ...sitemapMeta.keys()]);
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
        if (checkedUrls.has(k) || knownUrls.has(k)) continue;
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
      return null;
    }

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
    if (!ws || !ws.userId) return;
    const name = sitemap.label || hostOf(sitemap.url);
    const link = `/workspace/${ws.workspaceNumber}/sitemap/${sitemap._id}`;
    const notificationService = require('./notificationService');

    if (kind === 'failed') {
      await notificationService.emit({ userId: ws.userId, type: 'sitemap.crawl_failed', title: `Sitemap crawl failed: ${name}`, body: reason || 'Open it to see why and crawl again.', link });
      return;
    }

    const parts = [];
    if (stats.newUrls) parts.push(plural(stats.newUrls, 'new URL', 'new URLs'));
    if (stats.removedUrls) parts.push(plural(stats.removedUrls, 'removed URL', 'removed URLs'));
    if (stats.errors) parts.push(plural(stats.errors, 'broken URL', 'broken URLs'));
    const summary = parts.join(', ');
    await notificationService.emit({ userId: ws.userId, type: 'sitemap.changes', title: `Sitemap changes: ${name}`, body: `${summary}. Open it to see the URLs.`, link });

    if (trigger !== 'schedule') return;
    // The email goes out on its own: a slow mail server must not hold the
    // crawl's finish (and the org's next queued crawl) back.
    sendChangeEmail(sitemap, ws, { name, summary, rows, link }).catch((err) => {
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
async function sendChangeEmail(sitemap, ws, { name, summary, rows, link }) {
  const { getSettings } = require('./systemSettingsService');
  if (getSettings().emailNotificationsEnabled === false) return;
  const User = require('../models/User');
  const owner = await User.findById(ws.userId).select('email profile preferences').lean();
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
  },
  __setTestDeps,
  __resetTestDeps,
  __resetCaches,
};
