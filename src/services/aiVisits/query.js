/**
 * AI Visits: read side of the workspace API (aiv/SPEC.md section 6).
 *
 *   rangeInfo(range, now)        7d / 28d / 90d ending TODAY (UTC, today
 *                                included) and the previous range of the same
 *                                length; or { start, end } with own days
 *                                (Client Dashboard, never from a request here)
 *   overview(site, opts)         OverviewResponse
 *   pages(site, query)           PagesResponse (one per-path scan of the site
 *                                and range, cached 60 s; filters, sorts and
 *                                paging run on the cached rows)
 *   pagesCsv(site, query)        the same rows as a formula-safe CSV
 *   referrals(site, opts)        ReferralsResponse
 *   catalogView()                bot / company / assistant lookups (lane A catalog)
 *
 * Reads only AiVisitDay / AiVisitPage rows of the given site (the caller has
 * already scoped the site to the workspace). Day docs carry per-bot counters;
 * companies and purposes come from the catalog, so a bot moved to another
 * company or purpose is reported under the new one.
 */

const AiVisitSite = require('../../models/AiVisitSite');
const AiVisitDay = require('../../models/AiVisitDay');
const AiVisitPage = require('../../models/AiVisitPage');
const { AivError, aivModule } = require('./sites');
const insights = require('./insights');

/** Every tracker source, and the server ones (bot hits). 'tag' is the visitor tag (referrals). */
const SOURCES = AiVisitSite.SOURCES || ['wordpress', 'cloudflare', 'nextjs', 'node', 'php', 'api', 'tag'];
const SERVER_SOURCES = SOURCES.filter((s) => s !== 'tag');

const PURPOSES = ['user', 'search', 'agent', 'training'];
const RANGE_DAYS = { '7d': 7, '28d': 28, '90d': 90 };
const DAY_MS = 24 * 60 * 60 * 1000;
const TOP_COMPANIES = 6;
const PAGE_LIMIT_DEFAULT = 50;
const PAGE_LIMIT_MAX = 200;
const PAGE_OFFSET_MAX = 100000;
const CSV_MAX_ROWS = 5000;
const REFERRAL_PAGES_MAX = 50;
const Q_MAX = 200;
// "(other)" (paths past the daily distinct-path cap, kind 'other') holds
// content pages, so it lists with the pages, never with the files (C35).
const PAGE_KINDS = ['page', 'other'];
const FILE_KINDS = ['robots', 'llms', 'sitemap', 'feed', 'asset'];
const KIND_LABELS = {
  page: 'Page', robots: 'robots.txt', llms: 'llms.txt', sitemap: 'Sitemap', feed: 'Feed', asset: 'File', other: 'Other pages',
};
const PURPOSE_LABELS = { user: 'Live answers', search: 'AI search', agent: 'AI agents', training: 'Training' };

/**
 * The per-path scan behind /pages and /pages.csv (C31): one aggregation per
 * site and range, kept in memory so Load more, sort and filter changes and
 * the CSV reuse it. 60 s of staleness is fine (the ingest flushes every
 * 15 s). The scan keeps the busiest `pathScanMax` paths; only past that is
 * PagesResponse.truncated true (total is then a floor). Mutable for tests.
 */
const limits = {
  pathScanMax: 10000,
  cacheTtlMs: 60 * 1000,
  cacheMax: 200,
  // Cached rows across every entry (a busy site's 10,000 rows weigh a few MB).
  cacheRowBudget: 100000,
  maxTimeMs: 15000,
};

const lastTime = (item) => (item.last === null ? -Infinity : item.last);
const errorCount = (item) => (item.errors === null ? -1 : item.errors);
/** Row comparators; ties fall back to the path (byte order, like Mongo). */
const PAGE_SORTS = {
  hits: (a, b) => b.hits - a.hits,
  live: (a, b) => b.user - a.user || b.hits - a.hits,
  referrals: (a, b) => b.refs - a.refs || b.hits - a.hits,
  // Errors are n/a under a purpose or company filter: they then order by hits.
  errors: (a, b) => errorCount(b) - errorCount(a) || b.hits - a.hits,
  last: (a, b) => lastTime(b) - lastTime(a),
};

const BUSY_LIST = 'This list took too long to build. Try again in a minute, or pick a shorter range.';
const BUSY_VIEW = 'This view took too long to load. Try again in a minute, or pick a shorter range.';

/**
 * Runs an aggregation (built by `build`) with the time limit every heavy
 * read shares (C31). A run past it answers 503 AIV_BUSY with `message`,
 * never a pool connection held without a limit.
 */
async function timedAggregate(build, message) {
  try {
    return await build().option({ maxTimeMS: limits.maxTimeMs }).allowDiskUse(true);
  } catch (err) {
    if (err && (err.code === 50 || err.codeName === 'MaxTimeMSExpired')) throw new AivError(503, 'AIV_BUSY', message);
    throw err;
  }
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const iso = (d) => (d ? new Date(d).toISOString() : null);
const zeros = (n) => new Array(n).fill(0);
const purposeZeros = () => ({ user: 0, search: 0, agent: 0, training: 0 });
const round1 = (x) => Math.round(x * 10) / 10;

// ─── ranges ───────────────────────────────────────────────────────────────

function dayOf(t) {
  return new Date(t).toISOString().slice(0, 10);
}

function addDays(day, n) {
  return dayOf(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS);
}

/** '7d' | '28d' | '90d' (default '28d'); anything else is 400 AIV_BAD_RANGE. */
function parseRange(raw, fallback = '28d') {
  if (raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string' || !Object.prototype.hasOwnProperty.call(RANGE_DAYS, raw)) {
    throw new AivError(400, 'AIV_BAD_RANGE', 'Choose a range of 7d, 28d or 90d.');
  }
  return raw;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (v) => typeof v === 'string' && DAY_RE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00.000Z`));

/**
 * The same shape for chosen days, both included. `prevStart` / `prevEnd` name
 * another range to compare with (last year); without them it is the same
 * number of days just before.
 */
function customRangeInfo({ start, end, prevStart, prevEnd }) {
  if (!isDay(start) || !isDay(end) || start > end) throw new AivError(400, 'AIV_BAD_RANGE', 'Choose a first and a last day.');
  const length = Math.round((Date.parse(end) - Date.parse(start)) / DAY_MS) + 1;
  const days = [];
  for (let i = 0; i < length; i++) days.push(addDays(start, i));
  const own = isDay(prevStart) && isDay(prevEnd) && prevStart <= prevEnd;
  const before = addDays(start, -1);
  return {
    range: 'custom', start, end, days,
    prevStart: own ? prevStart : addDays(before, -(length - 1)),
    prevEnd: own ? prevEnd : before,
  };
}

/** RangeInfo of FE lib/types.ts. Days are UTC; the range ends today and includes it. */
function rangeInfo(range, now = new Date()) {
  if (range && typeof range === 'object') return customRangeInfo(range);
  const length = RANGE_DAYS[range];
  if (!length) throw new AivError(400, 'AIV_BAD_RANGE', 'Choose a range of 7d, 28d or 90d.');
  const end = dayOf(now);
  const start = addDays(end, -(length - 1));
  const prevEnd = addDays(start, -1);
  const prevStart = addDays(prevEnd, -(length - 1));
  const days = [];
  for (let i = 0; i < length; i++) days.push(addDays(start, i));
  return { range, start, end, days, prevStart, prevEnd };
}

// ─── catalog view ─────────────────────────────────────────────────────────

let _view = null;

/**
 * Lookups over the lane A catalog, rebuilt when CATALOG_VERSION changes.
 * assistantCompany maps an assistant id (chatgpt) to its company id (openai).
 */
function catalogView() {
  const catalog = aivModule('catalog');
  const version = String(catalog.CATALOG_VERSION || '');
  if (_view && _view.version === version && _view.source === catalog) return _view;
  const bots = new Map((catalog.BOTS || []).map((b) => [b.id, b]));
  const companies = new Map((catalog.COMPANIES || []).map((c) => [c.id, c]));
  const assistantCompany = new Map();
  for (const c of companies.values()) if (c.assistant) assistantCompany.set(c.assistant, c.id);
  const ac = catalog.ASSISTANT_COMPANY;
  const entries = ac instanceof Map ? [...ac.entries()] : Object.entries(ac || {});
  for (const [assistant, company] of entries) {
    if (typeof company === 'string' && companies.has(company)) assistantCompany.set(assistant, company);
  }
  const assistants = new Map();
  let pub = null;
  try {
    pub = typeof catalog.publicCatalog === 'function' ? catalog.publicCatalog() : null;
  } catch (err) {
    console.error('[aiVisits] publicCatalog failed:', err.message);
  }
  for (const a of (pub && pub.assistants) || []) assistants.set(a.id, { id: a.id, label: a.label || a.id, company: a.company || null });
  if (!assistants.size) {
    for (const a of require('../aiReferrers').listAssistants()) {
      assistants.set(a.id, { id: a.id, label: a.label, company: assistantCompany.get(a.id) || null });
    }
  }
  const companyLabel = (id) => (companies.get(id) && companies.get(id).label) || (id === 'other' ? 'Other' : id);
  _view = {
    version,
    source: catalog,
    bots,
    companies,
    assistants,
    assistantCompany,
    bot: (id) => bots.get(id) || null,
    companyOf: (botId) => (bots.get(botId) && bots.get(botId).company) || 'other',
    purposeOf: (botId) => {
      const p = bots.get(botId) && bots.get(botId).purpose;
      return PURPOSES.includes(p) ? p : null;
    },
    companyLabel,
    assistantLabel: (id) => (assistants.get(id) && assistants.get(id).label) || id,
    companyOfAssistant: (id) => assistantCompany.get(id) || (assistants.get(id) && assistants.get(id).company) || null,
    hasAssistant: (companyId) => [...assistantCompany.values()].includes(companyId),
  };
  return _view;
}

// ─── overview ─────────────────────────────────────────────────────────────

function sumValues(obj) {
  let n = 0;
  for (const v of Object.values(obj || {})) n += num(v);
  return n;
}

const field0 = (name) => ({ $ifNull: [`$${name}`, 0] });

/**
 * From the page rows of the range:
 *  - pages: distinct pages (kind page) AI bots read;
 *  - errors: bot hits answered 4xx or 5xx on the rows the Pages tab lists
 *    by default (kind=pages: kind page plus the "(other)" overflow bucket,
 *    PAGE_KINDS), and knownStatus: bot hits on those rows whose status the
 *    tracker saw (the error rate's base). robots.txt, llms.txt and file
 *    errors are left out (C25): a missing robots.txt is harmless and the
 *    default Pages view hides files. The Overview's "See pages" link opens
 *    that same view sorted by errors, so both show the same errors (C25, C35);
 *  - llmsHits: llms.txt reads that were served: hits with a known status
 *    other than 4xx / 5xx (a missing llms.txt is never "read").
 * Runs under the shared time limit (503 AIV_BUSY past it).
 */
async function pageFacts(siteId, r) {
  const [res] = await timedAggregate(() => AiVisitPage.aggregate([
    { $match: { siteId, day: { $gte: r.start, $lte: r.end }, kind: { $in: [...PAGE_KINDS, 'llms'] }, n: { $gt: 0 } } },
    {
      $facet: {
        pages: [{ $match: { kind: 'page' } }, { $group: { _id: '$path' } }, { $count: 'n' }],
        errors: [
          { $match: { kind: { $in: PAGE_KINDS } } },
          {
            $group: {
              _id: null,
              errors: { $sum: { $add: [field0('e4'), field0('e5')] } },
              knownStatus: { $sum: { $subtract: [field0('n'), field0('e0')] } },
            },
          },
        ],
        llms: [
          { $match: { kind: 'llms' } },
          {
            $group: {
              _id: null,
              n: { $sum: { $max: [0, { $subtract: [field0('n'), { $add: [field0('e4'), field0('e5'), field0('e0')] }] }] } },
            },
          },
        ],
      },
    },
  ]), BUSY_VIEW);
  const errors = (res && res.errors && res.errors[0]) || {};
  return {
    pages: (res && res.pages && res.pages[0] && res.pages[0].n) || 0,
    errors: num(errors.errors),
    knownStatus: Math.max(0, num(errors.knownStatus)),
    llmsHits: (res && res.llms && res.llms[0] && res.llms[0].n) || 0,
  };
}

/** The UTC day of a date, or null when it is missing or invalid. */
function safeDay(value) {
  if (!value) return null;
  const t = new Date(value);
  return Number.isNaN(t.getTime()) ? null : t.toISOString().slice(0, 10);
}

/** The earliest UTC day one of `sources` first reported (firstBySource), or null. */
function firstSourceDay(site, sources) {
  const by = site && site.firstBySource;
  if (!by || typeof by !== 'object') return null;
  let best = null;
  for (const s of sources) {
    const d = safeDay(by[s]);
    if (d && (!best || d < best)) best = d;
  }
  return best;
}

/**
 * Whether tracking covered the whole previous range, per input (C24, D5):
 * the input's first report is on or before the previous range's first day
 * (UTC), so its prev* numbers can be compared.
 *  - bots (AI bot hits, live answers, companies): the earliest first report
 *    of a server tracker (firstBySource of a server source; an install check
 *    counts); the site's first event when no server source is stamped;
 *  - refs (Visitors from AI): the visitor tag's first report
 *    (firstBySource.tag); the site's first event only when no source is
 *    stamped at all.
 * A visitor tag added after a server tracker (or the reverse) then never
 * reads as growth of the later input.
 */
function comparability(site, r) {
  const firstEvent = safeDay(site && site.firstEventAt);
  const stamped = firstSourceDay(site, SOURCES) !== null;
  const bots = firstSourceDay(site, SERVER_SOURCES) || firstEvent;
  const refs = stamped ? firstSourceDay(site, ['tag']) : firstEvent;
  return { bots: !!bots && bots <= r.prevStart, refs: !!refs && refs <= r.prevStart };
}

function recentDto(site, view) {
  const list = Array.isArray(site.recent) ? site.recent.slice() : [];
  list.sort((a, b) => new Date(b.at) - new Date(a.at));
  return list.map((e) => {
    let label = e.id || '';
    let company = null;
    let purpose = null;
    if (e.kind === 'bot') {
      const bot = view.bot(e.id);
      label = bot ? bot.name : e.id;
      company = bot ? bot.company : null;
      purpose = view.purposeOf(e.id);
    } else if (e.kind === 'ref') {
      label = view.assistantLabel(e.id);
      company = view.companyOfAssistant(e.id);
    } else {
      label = 'Install check';
    }
    return {
      at: iso(e.at),
      kind: e.kind,
      id: e.kind === 'check' ? 'check' : String(e.id || ''),
      label,
      company,
      purpose,
      path: e.path || '/',
      status: typeof e.status === 'number' ? e.status : null,
      verified: e.verified || null,
      source: e.source || null,
    };
  });
}

/**
 * GET /:siteId/overview. `access` is the cached robots.txt audit
 * (site.access) used by the "blocked but still visiting" insight.
 */
async function overview(site, { range = '28d', now = new Date(), canManage = false } = {}) {
  const r = rangeInfo(range, now);
  const view = catalogView();
  const [days, facts] = await Promise.all([
    AiVisitDay.find({ siteId: site._id, day: { $gte: r.prevStart, $lte: r.end } }).lean(),
    pageFacts(site._id, r),
  ]);

  const n = r.days.length;
  const index = new Map(r.days.map((d, i) => [d, i]));
  const lastWeekStart = addDays(r.end, -6);
  const comparable = comparability(site, r);
  const totals = {
    hits: 0, prevHits: 0, live: 0, prevLive: 0, referrals: 0, prevReferrals: 0,
    pages: facts.pages, verified: 0, unverified: 0, errors: 0, capped: 0,
    // prevComparable: the AI bot numbers; prevComparableRefs: Visitors from AI.
    prevComparable: comparable.bots,
    prevComparableRefs: comparable.refs,
  };
  const statuses = { s0: 0, s2: 0, s3: 0, s4: 0, s5: 0 };
  const byPurpose = { user: zeros(n), search: zeros(n), agent: zeros(n), training: zeros(n) };
  const referralSeries = zeros(n);
  const companies = new Map();
  const companyDaily = new Map();
  const refsByCompany = new Map();
  const botHits = new Map(); // botId -> hits in the range (insights)

  const acc = (id) => {
    if (!companies.has(id)) {
      companies.set(id, {
        id, hits: 0, prevHits: 0, lastWeek: 0, byPurpose: purposeZeros(), verified: 0, unverified: 0, lastSeen: null, bots: new Map(),
      });
      companyDaily.set(id, zeros(n));
    }
    return companies.get(id);
  };

  for (const doc of days) {
    const i = index.get(doc.day);
    const current = i !== undefined;
    const previous = !current && doc.day >= r.prevStart && doc.day <= r.prevEnd;
    if (!current && !previous) continue;
    for (const [botId, b] of Object.entries(doc.bots || {})) {
      const hits = num(b && b.n);
      if (!hits) continue;
      const companyId = view.companyOf(botId);
      const purpose = view.purposeOf(botId);
      const c = acc(companyId);
      if (!c.lastSeen || doc.day > c.lastSeen) c.lastSeen = doc.day;
      if (!current) {
        totals.prevHits += hits;
        c.prevHits += hits;
        if (purpose === 'user') totals.prevLive += hits;
        continue;
      }
      const v = num(b.v);
      const u = num(b.u);
      totals.hits += hits;
      totals.verified += v;
      totals.unverified += u;
      for (const s of ['s0', 's2', 's3', 's4', 's5']) statuses[s] += num(b[s]);
      if (purpose === 'user') totals.live += hits;
      if (purpose) {
        byPurpose[purpose][i] += hits;
        c.byPurpose[purpose] += hits;
      }
      c.hits += hits;
      c.verified += v;
      c.unverified += u;
      if (doc.day >= lastWeekStart) c.lastWeek += hits;
      companyDaily.get(companyId)[i] += hits;
      const bot = c.bots.get(botId) || { hits: 0, verified: 0, unverified: 0 };
      bot.hits += hits;
      bot.verified += v;
      bot.unverified += u;
      c.bots.set(botId, bot);
      botHits.set(botId, (botHits.get(botId) || 0) + hits);
    }
    const assistants = doc.assistants || {};
    const refs = Object.keys(assistants).length ? sumValues(assistants) : num(doc.refs);
    if (current) {
      totals.referrals += refs;
      totals.capped += num(doc.capped);
      referralSeries[i] += refs;
      for (const [a, v] of Object.entries(assistants)) {
        const companyId = view.companyOfAssistant(a);
        if (companyId) refsByCompany.set(companyId, (refsByCompany.get(companyId) || 0) + num(v));
      }
    } else {
      totals.prevReferrals += refs;
    }
  }
  // Companies whose assistant referred visits but whose bots did not visit.
  for (const [companyId, refs] of refsByCompany) if (refs > 0) acc(companyId);

  // Errors count the rows of the default Pages view only: kind page and
  // "(other)" (C25, C35). n/a when no bot hit of the range came
  // with a status code (Next.js proxy, the API without status): 0 would claim
  // there were no errors (C14).
  totals.errors = totals.hits > 0 && statuses.s0 >= totals.hits ? null : facts.errors;

  // Referral counts are known once the visitor tag ever reported (its source
  // stamp or any referred visit) or the ranges hold referred visits; the KPI
  // and the company column then show numbers (0 included) instead of n/a.
  const tagSeen = !!((site.lastBySource && site.lastBySource.tag) || site.lastRefAt)
    || totals.referrals > 0 || totals.prevReferrals > 0;
  const refsKnown = tagSeen;
  const companyList = [...companies.values()]
    .filter((c) => c.hits > 0 || c.prevHits > 0 || (refsByCompany.get(c.id) || 0) > 0)
    .map((c) => {
      const referrals = refsKnown && view.hasAssistant(c.id) ? refsByCompany.get(c.id) || 0 : null;
      return {
        id: c.id,
        label: view.companyLabel(c.id),
        hits: c.hits,
        prevHits: c.prevHits,
        byPurpose: c.byPurpose,
        referrals,
        ratio: referrals ? round1(c.hits / referrals) : null,
        verified: c.verified,
        unverified: c.unverified,
        lastSeen: c.lastSeen,
        bots: [...c.bots.entries()]
          .map(([id, b]) => {
            const bot = view.bot(id);
            return {
              id,
              name: bot ? bot.name : id,
              purpose: view.purposeOf(id) || 'training',
              hits: b.hits,
              verified: b.verified,
              unverified: b.unverified,
            };
          })
          .sort((a, b) => b.hits - a.hits || a.id.localeCompare(b.id)),
        _lastWeek: c.lastWeek,
      };
    })
    .sort((a, b) => b.hits - a.hits || b.prevHits - a.prevHits || a.label.localeCompare(b.label));

  // byCompany: the top 6 companies of the range plus "other" (everything else).
  const ranked = companyList.filter((c) => c.hits > 0 && c.id !== 'other');
  const top = ranked.slice(0, TOP_COMPANIES);
  const topIds = new Set(top.map((c) => c.id));
  const other = zeros(n);
  for (const [id, values] of companyDaily) {
    if (topIds.has(id)) continue;
    values.forEach((v, i) => { other[i] += v; });
  }
  const byCompany = top.map((c) => ({ id: c.id, label: c.label, values: companyDaily.get(c.id) }));
  if (other.some((v) => v > 0)) byCompany.push({ id: 'other', label: 'Other', values: other });

  const serverSeen = Object.entries(site.lastBySource || {}).some(([s, at]) => s !== 'tag' && !!at);
  const insightList = insights.build({
    site,
    range: r,
    totals,
    companies: companyList,
    botHits,
    llmsHits: facts.llmsHits,
    errorBase: facts.knownStatus,
    access: site.access || null,
    tagSeen,
    canManage,
    view,
  });

  return {
    site: { id: String(site._id), host: site.host },
    range: r,
    totals,
    series: { days: r.days, byPurpose, referrals: referralSeries, byCompany },
    companies: companyList.map(({ _lastWeek, ...c }) => c),
    statuses,
    insights: insightList,
    recent: recentDto(site, view),
    tracking: {
      firstEventAt: iso(site.firstEventAt),
      lastEventAt: iso(site.lastEventAt),
      tagSeen,
      serverSeen,
    },
  };
}

// ─── pages ────────────────────────────────────────────────────────────────

function oneString(query, name) {
  const v = query ? query[name] : undefined;
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new AivError(400, 'AIV_BAD_QUERY', `${name} must be given once, as text.`);
  return v;
}

function intParam(query, name, { min, max, fallback }) {
  const raw = oneString(query, name);
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d{1,7}$/.test(raw)) throw new AivError(400, 'AIV_BAD_QUERY', `${name} must be a whole number.`);
  const v = Number(raw);
  if (v < min || v > max) throw new AivError(400, 'AIV_BAD_QUERY', `${name} must be between ${min} and ${max}.`);
  return v;
}

/** The whitelisted query of /pages and /pages.csv. */
function parsePagesQuery(query, { csv = false } = {}) {
  const range = parseRange(query ? query.range : undefined);
  const purpose = oneString(query, 'purpose') || null;
  if (purpose && !PURPOSES.includes(purpose)) {
    throw new AivError(400, 'AIV_BAD_QUERY', 'purpose must be user, search, agent or training.');
  }
  const company = oneString(query, 'company') || null;
  if (company && company !== 'other' && !catalogView().companies.has(company)) {
    throw new AivError(400, 'AIV_BAD_QUERY', 'Unknown company.');
  }
  const kind = oneString(query, 'kind') || 'all';
  if (!['pages', 'files', 'all'].includes(kind)) throw new AivError(400, 'AIV_BAD_QUERY', 'kind must be pages, files or all.');
  const q = (oneString(query, 'q') || '').trim();
  if (q.length > Q_MAX) throw new AivError(400, 'AIV_BAD_QUERY', `The search can be at most ${Q_MAX} characters.`);
  const sort = oneString(query, 'sort') || 'hits';
  if (!Object.prototype.hasOwnProperty.call(PAGE_SORTS, sort)) {
    throw new AivError(400, 'AIV_BAD_QUERY', 'sort must be hits, live, referrals, errors or last.');
  }
  const limit = csv ? CSV_MAX_ROWS : intParam(query, 'limit', { min: 1, max: PAGE_LIMIT_MAX, fallback: PAGE_LIMIT_DEFAULT });
  const offset = csv ? 0 : intParam(query, 'offset', { min: 0, max: PAGE_OFFSET_MAX, fallback: 0 });
  return { range, purpose, company, kind, q, sort, limit, offset };
}

// ─── per-path scan (cached) ───────────────────────────────────────────────

const pathCache = new Map(); // `${siteId}|${start}|${end}` -> { at, size, promise }, oldest use first
let pathCacheRows = 0;

function dropPathEntry(key) {
  const e = pathCache.get(key);
  if (!e) return;
  pathCache.delete(key);
  pathCacheRows -= e.size;
}

function trimPathCache(now) {
  for (const [key, e] of pathCache) if (now - e.at >= limits.cacheTtlMs) dropPathEntry(key);
  while (pathCache.size > limits.cacheMax || pathCacheRows > limits.cacheRowBudget) {
    const oldest = pathCache.keys().next().value;
    if (oldest === undefined) break;
    dropPathEntry(oldest);
  }
}

/** { botId: n } maps of several page rows summed into one Map. */
function mergeCounts(list) {
  const out = new Map();
  for (const obj of Array.isArray(list) ? list : []) {
    if (!obj || typeof obj !== 'object') continue;
    for (const [k, v] of Object.entries(obj)) {
      const n = num(v);
      if (n) out.set(k, (out.get(k) || 0) + n);
    }
  }
  return out;
}

/** Every path of the range with its counters and summed maps, busiest first. */
async function scanPaths(siteId, r) {
  const docs = await timedAggregate(() => AiVisitPage.aggregate([
    { $match: { siteId, day: { $gte: r.start, $lte: r.end } } },
    {
      $group: {
        _id: '$path',
        kind: { $first: '$kind' },
        n: { $sum: '$n' },
        rn: { $sum: '$rn' },
        e4: { $sum: '$e4' },
        e5: { $sum: '$e5' },
        e0: { $sum: '$e0' },
        last: { $max: '$last' },
        b: { $push: '$b' },
        r: { $push: '$r' },
      },
    },
    { $sort: { n: -1, rn: -1, _id: 1 } },
    { $limit: limits.pathScanMax + 1 },
  ]), BUSY_LIST);
  const list = (docs || []).filter((d) => typeof d._id === 'string');
  const truncated = list.length > limits.pathScanMax;
  const rows = (truncated ? list.slice(0, limits.pathScanMax) : list).map((d) => ({
    path: d._id,
    kind: d.kind || 'page',
    n: num(d.n),
    rn: num(d.rn),
    e4: num(d.e4),
    e5: num(d.e5),
    e0: num(d.e0),
    last: d.last ? new Date(d.last) : null,
    b: mergeCounts(d.b),
    r: mergeCounts(d.r),
  }));
  return { rows, truncated };
}

/**
 * The cached scan of a site and range. Identical requests share one
 * in-flight aggregation; a failed one is not kept. The cached rows are
 * shared: callers never change them.
 */
function pathRows(site, r) {
  const key = `${String(site._id)}|${r.start}|${r.end}`;
  const now = Date.now();
  const hit = pathCache.get(key);
  if (hit && now - hit.at < limits.cacheTtlMs) {
    pathCache.delete(key);
    pathCache.set(key, hit);
    return hit.promise;
  }
  if (hit) dropPathEntry(key);
  const entry = { at: now, size: 0, promise: null };
  entry.promise = scanPaths(site._id, r).then(
    (result) => {
      if (pathCache.get(key) === entry) {
        entry.size = result.rows.length;
        pathCacheRows += entry.size;
        trimPathCache(Date.now());
      }
      return result;
    },
    (err) => {
      if (pathCache.get(key) === entry) dropPathEntry(key);
      throw err;
    }
  );
  pathCache.set(key, entry);
  trimPathCache(now);
  return entry.promise;
}

/** Bot ids counted by the filter (null: every bot) and assistant ids of the company filter. */
function filterIds(view, { purpose, company }) {
  let botIds = null;
  if (purpose || company) {
    botIds = [...view.bots.values()]
      .filter((b) => (!purpose || b.purpose === purpose) && (!company || (b.company || 'other') === company))
      .map((b) => b.id);
  }
  let assistantIds = null;
  if (company) {
    assistantIds = [...view.assistants.keys(), ...view.assistantCompany.keys()]
      .filter((a, i, all) => all.indexOf(a) === i && view.companyOfAssistant(a) === company);
  }
  return { botIds, assistantIds };
}

/**
 * The rows of a /pages query, filtered and sorted (not paged), from the
 * cached scan. Per row:
 *  - hits / byPurpose / refs follow the purpose and company filter;
 *  - e4 / e5 / errors are null while a filter is on (errors are stored per
 *    page, not per bot: C8, C12) and when no hit on the page came with a
 *    status code (e0 >= n: C14);
 *  - last is the last visit of any bot or visitor (not filtered).
 * `truncated`: the scan stopped at limits.pathScanMax (total is a floor).
 */
async function pageTotals(site, r, f, view) {
  const { botIds, assistantIds } = filterIds(view, f);
  const botSet = botIds ? new Set(botIds) : null;
  const assistantSet = assistantIds ? new Set(assistantIds) : null;
  const scan = await pathRows(site, r);
  const kinds = f.kind === 'pages' ? PAGE_KINDS : f.kind === 'files' ? FILE_KINDS : null;
  const needle = f.q ? f.q.toLowerCase() : '';
  const list = [];
  for (const row of scan.rows) {
    if (kinds && !kinds.includes(row.kind)) continue;
    if (needle && !row.path.toLowerCase().includes(needle)) continue;
    const byPurpose = purposeZeros();
    let filtered = 0;
    for (const [id, v] of row.b) {
      if (botSet && !botSet.has(id)) continue;
      filtered += v;
      const p = view.purposeOf(id);
      if (p) byPurpose[p] += v;
    }
    const hits = botSet ? filtered : row.n;
    let refs = row.rn;
    if (assistantSet) {
      refs = 0;
      for (const [id, v] of row.r) if (assistantSet.has(id)) refs += v;
    }
    if (!(hits > 0 || (!f.purpose && refs > 0))) continue;
    const statusUnknown = row.n > 0 && row.e0 >= row.n;
    const errorsKnown = !botSet && !statusUnknown;
    list.push({
      row,
      hits,
      refs,
      byPurpose,
      user: byPurpose.user,
      e4: errorsKnown ? row.e4 : null,
      e5: errorsKnown ? row.e5 : null,
      errors: errorsKnown ? row.e4 + row.e5 : null,
      last: row.last ? row.last.getTime() : null,
    });
  }
  const cmp = PAGE_SORTS[f.sort];
  list.sort((a, b) => cmp(a, b) || (a.row.path < b.row.path ? -1 : a.row.path > b.row.path ? 1 : 0));
  return { rows: list, truncated: scan.truncated, botSet };
}

/** One PageRow of FE lib/types.ts (bots and companies follow the filter). */
function pageRowDto(item, view, botSet) {
  const bots = [...item.row.b.entries()]
    .filter(([id, v]) => v > 0 && (!botSet || botSet.has(id)))
    .map(([id, hits]) => ({ id, hits }))
    .sort((a, b) => b.hits - a.hits || a.id.localeCompare(b.id));
  const byCompany = new Map();
  for (const b of bots) {
    const c = view.companyOf(b.id);
    byCompany.set(c, (byCompany.get(c) || 0) + b.hits);
  }
  return {
    path: item.row.path,
    kind: item.row.kind || 'page',
    hits: item.hits,
    byPurpose: item.byPurpose,
    companies: [...byCompany.entries()]
      .map(([id, hits]) => ({ id, hits }))
      .sort((a, b) => b.hits - a.hits || a.id.localeCompare(b.id)),
    bots,
    referrals: item.refs,
    errors4xx: item.e4,
    errors5xx: item.e5,
    lastAt: iso(item.row.last),
  };
}

/**
 * GET /:siteId/pages -> PagesResponse. Page with offset while
 * offset + rows.length < total; truncated only when the scan hit its cap
 * (C23, C37).
 */
async function pages(site, query, { now = new Date() } = {}) {
  const f = parsePagesQuery(query);
  const r = rangeInfo(f.range, now);
  const view = catalogView();
  const { rows, truncated, botSet } = await pageTotals(site, r, f, view);
  return {
    range: r,
    rows: rows.slice(f.offset, f.offset + f.limit).map((item) => pageRowDto(item, view, botSet)),
    total: rows.length,
    truncated,
  };
}

// CSV (RFC 4180, CRLF) with the CWE-1236 formula guard of FE sites/lib/exportCsv.ts.
const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

function escapeCsvField(value) {
  let s = value == null ? '' : String(value);
  if (FORMULA_START.test(s) && !PLAIN_NUMBER.test(s)) s = `'${s}`;
  return /[",\n\r]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const csvLine = (cells) => cells.map(escapeCsvField).join(',');

/**
 * GET /:siteId/pages.csv: every row of the filter (top CSV_MAX_ROWS), with a
 * short header block saying what the file covers.
 * @returns {Promise<{ filename: string, csv: string }>}
 */
async function pagesCsv(site, query, { now = new Date() } = {}) {
  const f = parsePagesQuery(query, { csv: true });
  const r = rangeInfo(f.range, now);
  const view = catalogView();
  const { rows: all, truncated, botSet } = await pageTotals(site, r, f, view);
  const total = all.length;
  const rows = all.slice(0, CSV_MAX_ROWS);
  const filters = [
    f.purpose ? PURPOSE_LABELS[f.purpose] : null,
    f.company ? view.companyLabel(f.company) : null,
    f.kind !== 'all' ? (f.kind === 'pages' ? 'Pages only' : 'Files only') : null,
    f.q ? `Path contains "${f.q}"` : null,
  ].filter(Boolean);
  const head = [
    ['Website', site.host],
    ['Date range (UTC)', `${r.start} to ${r.end}`],
    ['Filters', filters.length ? filters.join('; ') : 'None'],
  ];
  if (total > rows.length) head.push(['Note', `Only the top ${rows.length} of ${total} rows are included.`]);
  if (truncated) {
    head.push(['Note', `Only the ${limits.pathScanMax} busiest paths of this range were read. Pick a shorter range to see the others.`]);
  }
  if (botSet) head.push(['Note', 'With a filter on, errors read n/a and Last visit counts every AI visit.']);
  const header = ['Path', 'Type', 'AI bot hits', 'Live answers', 'AI search', 'AI agents', 'Training', 'Referred visits', '4xx errors', '5xx errors', 'Last visit (UTC)'];
  const orNa = (v) => (v === null || v === undefined ? 'n/a' : v);
  const lines = rows.map((item) => csvLine([
    item.row.path, KIND_LABELS[item.row.kind] || item.row.kind || '', item.hits,
    item.byPurpose.user, item.byPurpose.search, item.byPurpose.agent, item.byPurpose.training,
    item.refs, orNa(item.e4), orNa(item.e5), item.row.last ? iso(item.row.last) : 'n/a',
  ]));
  const csv = `${head.map(csvLine).join('\r\n')}\r\n\r\n${csvLine(header)}${lines.length ? `\r\n${lines.join('\r\n')}` : ''}\r\n`;
  const safeHost = String(site.host || 'site').replace(/[^a-z0-9.-]/gi, '-').slice(0, 80);
  return { filename: `ai-visits-pages-${safeHost}-${f.range}-${r.end}.csv`, csv };
}

// ─── referrals ────────────────────────────────────────────────────────────

/** GET /:siteId/referrals -> ReferralsResponse. */
async function referrals(site, { range = '28d', now = new Date() } = {}) {
  const r = rangeInfo(range, now);
  const view = catalogView();
  const [days, tuples] = await Promise.all([
    AiVisitDay.find({ siteId: site._id, day: { $gte: r.prevStart, $lte: r.end } }).select('day refs assistants').lean(),
    timedAggregate(() => AiVisitPage.aggregate([
      { $match: { siteId: site._id, day: { $gte: r.start, $lte: r.end }, rn: { $gt: 0 } } },
      { $project: { path: 1, r: { $objectToArray: { $ifNull: ['$r', {}] } } } },
      { $unwind: '$r' },
      { $group: { _id: { a: '$r.k', p: '$path' }, v: { $sum: '$r.v' } } },
      { $match: { v: { $gt: 0 } } },
      { $sort: { v: -1, '_id.p': 1 } },
      { $limit: 20000 },
    ]), BUSY_VIEW),
  ]);

  const n = r.days.length;
  const index = new Map(r.days.map((d, i) => [d, i]));
  const per = new Map(); // assistant -> { visits, prevVisits, values }
  const get = (id) => {
    if (!per.has(id)) per.set(id, { visits: 0, prevVisits: 0, values: zeros(n) });
    return per.get(id);
  };
  let visits = 0;
  let prevVisits = 0;
  for (const doc of days) {
    const i = index.get(doc.day);
    const current = i !== undefined;
    const previous = !current && doc.day >= r.prevStart && doc.day <= r.prevEnd;
    if (!current && !previous) continue;
    for (const [a, raw] of Object.entries(doc.assistants || {})) {
      const v = num(raw);
      if (!v) continue;
      const e = get(a);
      if (current) {
        e.visits += v;
        e.values[i] += v;
        visits += v;
      } else {
        e.prevVisits += v;
        prevVisits += v;
      }
    }
  }

  const topPage = new Map();
  const pagesByPath = new Map();
  for (const t of tuples) {
    const a = t._id.a;
    const p = t._id.p;
    const prev = topPage.get(a);
    if (!prev || t.v > prev.v || (t.v === prev.v && p < prev.p)) topPage.set(a, { p, v: t.v });
    const page = pagesByPath.get(p) || { path: p, visits: 0, assistants: [] };
    page.visits += t.v;
    page.assistants.push({ id: a, visits: t.v });
    pagesByPath.set(p, page);
  }
  const pageList = [...pagesByPath.values()]
    .sort((a, b) => b.visits - a.visits || a.path.localeCompare(b.path))
    .slice(0, REFERRAL_PAGES_MAX)
    .map((p) => ({ ...p, assistants: p.assistants.sort((x, y) => y.visits - x.visits || x.id.localeCompare(y.id)) }));

  const assistants = [...per.entries()]
    .filter(([, e]) => e.visits > 0 || e.prevVisits > 0)
    .map(([id, e]) => ({
      id,
      label: view.assistantLabel(id),
      visits: e.visits,
      prevVisits: e.prevVisits,
      topPage: topPage.has(id) ? topPage.get(id).p : null,
    }))
    .sort((a, b) => b.visits - a.visits || b.prevVisits - a.prevVisits || a.label.localeCompare(b.label));
  const byAssistant = assistants
    .filter((a) => a.visits > 0)
    .map((a) => ({ id: a.id, label: a.label, values: per.get(a.id).values }));

  return {
    range: r,
    totals: { visits, prevVisits },
    series: { days: r.days, byAssistant },
    assistants,
    pages: pageList,
    // Same rule as the overview: the tag reported at some point, or there are
    // referred visits in either range.
    tagSeen: !!((site.lastBySource && site.lastBySource.tag) || site.lastRefAt) || visits > 0 || prevVisits > 0,
    // The overview's prevComparableRefs: the visitor tag covered the whole
    // previous range, so prevVisits can be compared (C24).
    prevComparable: comparability(site, r).refs,
  };
}

/** Hits per bot id over the last 28 days (the access audit's hits28d). */
async function botHits28d(site, { now = new Date() } = {}) {
  const r = rangeInfo('28d', now);
  const days = await AiVisitDay.find({ siteId: site._id, day: { $gte: r.start, $lte: r.end } }).select('bots').lean();
  const out = new Map();
  for (const doc of days) {
    for (const [botId, b] of Object.entries(doc.bots || {})) {
      const hits = num(b && b.n);
      if (hits) out.set(botId, (out.get(botId) || 0) + hits);
    }
  }
  return out;
}

module.exports = {
  PURPOSES,
  RANGE_DAYS,
  PURPOSE_LABELS,
  parseRange,
  rangeInfo,
  addDays,
  dayOf,
  catalogView,
  comparability,
  overview,
  parsePagesQuery,
  // Client Dashboard (services/dashboardData): the cached per-path scan and
  // the counts of read pages, so its numbers are the AI Visits page's own.
  pathRows,
  pageFacts,
  pages,
  pagesCsv,
  escapeCsvField,
  referrals,
  botHits28d,
  PAGE_KINDS,
  FILE_KINDS,
  _limits: limits,
  _resetCatalogView: () => { _view = null; },
  _resetPathCache: () => { pathCache.clear(); pathCacheRows = 0; },
  _pathCacheStats: () => ({ entries: pathCache.size, rows: pathCacheRows }),
};
