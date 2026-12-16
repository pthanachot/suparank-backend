/**
 * AI Visits in the monthly client report (aiv/SPEC.md D15, section 8 lane E).
 *
 * aggregateForReport reads ONLY Mongo: the workspace's AiVisitSite rows and
 * the month's AiVisitDay / AiVisitPage rollups that the ingest aggregator
 * writes. Never raw hits, never an external API (the report invariant in
 * models/ReportSnapshot.js). The section is bounded and display safe:
 * counts, company labels, host names and URL paths (no query string, no
 * fragment, at most 200 chars). No IP address, user agent or key reaches it.
 *
 * Honesty rules:
 *  - undefined: the workspace has no tracked site. The snapshot key stays
 *    absent and the report shows nothing about AI Visits.
 *  - null: sites exist but no site's tracking covers a day of the month.
 *    aiVisitsReason() says why ('not_installed' | 'not_receiving' | 'no_data').
 *  - The two inputs are measured apart (D5): server trackers count AI bot
 *    hits, the visitor tag counts AI referral visits. Each input has its
 *    own span per site (C3): from the first day a source of that input
 *    reported (firstBySource, set once) to the last (lastBySource), widened
 *    by the month's rows holding that input. coverage.bots / coverage.refs
 *    are those spans clipped to the month (null: the input was not measured
 *    in the month, and its counts read null, never 0).
 *  - dataFrom / dataThrough: the days any input covered (the union), so a
 *    partial month is labelled, never shown as a full one. A 0 inside a
 *    span is real: tracked, and nothing seen.
 *  - gaps: runs of GAP_MIN_DAYS or more days in a row on which a site's
 *    server tracker sent nothing (no bot hit, no capped event) inside its
 *    span (C28: a pause, an outage, a tracker removed). The AI bot numbers
 *    of such a month are not compared; the report names the days. The
 *    visitor tag never makes gaps: it is quiet whenever no AI assistant
 *    sends anyone, so its quiet days stay real zeros (V3a-1, V3a-2).
 *  - lowerBound: requests a cache answers never reach a tracker.
 *    cappedEvents: events over the plan's daily cap, never counted (C27).
 *  - Month over month (comparePreviousMonth), per input: only when every
 *    site measuring that input in the two months has a span covering both
 *    of them whole (C3: a site or input added or stopped in between never
 *    reads as growth), neither month hit the daily cap, and, for the AI bot
 *    numbers, neither month has gaps.
 *  - Rows past their retention (AiVisitDay 400 days, AiVisitPage 120 days)
 *    are never read as zeros: the window starts at the first day still
 *    kept, and topPages is left empty when page rows of the window are gone.
 *  - topPages: content pages AI bots were served at least once (hits minus
 *    4xx / 5xx > 0), or that AI sent visitors to; error-only paths never
 *    reach a client (C30). Rows are ranked and shown by served hits, so a
 *    removed URL that bots keep requesting never leads; live answers are
 *    capped at that number. With several tracked sites each row names its
 *    host (C29).
 */

const AiVisitSite = require('../models/AiVisitSite');
const AiVisitDay = require('../models/AiVisitDay');
const AiVisitPage = require('../models/AiVisitPage');

const DAY_MS = 24 * 60 * 60 * 1000;

/** Purposes in display order ("Live answers" first: the headline metric). */
const PURPOSES = ['user', 'search', 'agent', 'training'];
/** Server tracker sources (bot hits). 'tag' is the visitor tag (referrals). */
const SERVER_SOURCES = (AiVisitSite.SOURCES || []).filter((s) => s !== 'tag');

const HOSTS_CAP = 5;
const COMPANIES_CAP = 8;
const PAGES_CAP = 10;
const PATH_MAX = 200;
/** Days in a row with no event at all that make a month not fully tracked (C28). */
const GAP_MIN_DAYS = 3;
const GAPS_CAP = 10;
/** The aggregator's bucket for paths past the daily distinct-path cap. */
const OVERFLOW_PATH = '(other)';
/** Page kinds that are files, not content pages: left out of topPages. */
const FILE_KINDS = ['robots', 'llms', 'sitemap', 'feed', 'asset'];

const SITE_FIELDS = 'host firstEventAt lastEventAt lastBotAt lastRefAt lastTestAt firstBySource lastBySource plugin.at';

/**
 * The two inputs (D5): the stamps that bound each one's span, the site's
 * last event time of that kind, and the day-row count that holds it.
 */
const INPUTS = {
  bots: { sources: SERVER_SOURCES, lastAt: 'lastBotAt', field: 'hits' },
  refs: { sources: ['tag'], lastAt: 'lastRefAt', field: 'refs' },
};
const INPUT_IDS = Object.keys(INPUTS);

// ─── Day helpers (UTC 'YYYY-MM-DD') ─────────────────────────────

function _dayOf(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/** 'YYYY-MM' of the month before `period`. */
function _previousPeriod(period) {
  const [year, month] = String(period).split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** First and last day of the report month, from bounds (else the period). */
function _monthDays(period, bounds) {
  let start = bounds && bounds.start;
  let end = bounds && bounds.end;
  if (!(start instanceof Date) || !(end instanceof Date)) {
    const [year, month] = String(period).split('-').map(Number);
    start = new Date(Date.UTC(year, month - 1, 1));
    end = new Date(Date.UTC(year, month, 1));
  }
  return { first: _dayOf(start), last: _dayOf(new Date(end.getTime() - DAY_MS)) };
}

/**
 * The earliest day whose rows a TTL of `ttlDays` still keeps: Mongo drops a
 * row once its `date` (the day at 00:00 UTC) is older than now - ttl.
 */
function _retainedFrom(now, ttlDays) {
  const cutoff = now.getTime() - ttlDays * DAY_MS;
  return _dayOf(new Date(Math.ceil(cutoff / DAY_MS) * DAY_MS));
}

function _count(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

// ─── Bot catalog (lane A, services/aiVisits/catalog.js) ─────────

/** BOTS / COMPANIES as entries with an id, whether arrays or id-keyed maps. */
function _entries(list) {
  if (Array.isArray(list)) return list.filter((e) => e && typeof e.id === 'string' && e.id);
  if (list && typeof list === 'object') {
    return Object.entries(list)
      .filter(([, e]) => e && typeof e === 'object')
      .map(([id, e]) => ({ ...e, id: typeof e.id === 'string' && e.id ? e.id : id }));
  }
  return [];
}

/**
 * The catalog as two lookups: bot id -> { company, purpose } and company id
 * -> label. `source` is the catalog module (tests pass their own). A build
 * without the catalog module is not an error: every bot then reads as its
 * own company, labelled by its id.
 */
function _indexCatalog(source) {
  const bots = new Map();
  for (const b of _entries(source && source.BOTS)) {
    bots.set(b.id, {
      company: typeof b.company === 'string' && b.company ? b.company : 'other',
      purpose: PURPOSES.includes(b.purpose) ? b.purpose : null,
    });
  }
  const labels = new Map();
  for (const c of _entries(source && source.COMPANIES)) {
    if (typeof c.label === 'string' && c.label.trim()) labels.set(c.id, c.label.trim());
  }
  return {
    bot(id) {
      if (bots.has(id)) return bots.get(id);
      // A bot the catalog no longer lists counts under "Other"; with no
      // catalog at all, under its own id.
      return { company: source ? 'other' : id, purpose: null };
    },
    label(companyId) {
      return labels.get(companyId) || companyId;
    },
    userBotIds() {
      return [...bots].filter(([, b]) => b.purpose === 'user').map(([id]) => id);
    },
  };
}

function _loadCatalog() {
  try {
    return require('./aiVisits/catalog');
  } catch (err) {
    const first = String((err && err.message) || '').split('\n')[0];
    if (err && err.code === 'MODULE_NOT_FOUND' && first.includes('aiVisits/catalog')) return null;
    throw err;
  }
}

// ─── Coverage ───────────────────────────────────────────────────

async function _loadSites(workspaceId) {
  const sites = await AiVisitSite.find({ workspaceId }).select(SITE_FIELDS).lean();
  return Array.isArray(sites) ? sites : [];
}

/** The earliest (later=false) or latest day among `sources` of a per-source stamp map. */
function _stampDay(by, sources, later) {
  if (!by || typeof by !== 'object') return null;
  let best = null;
  for (const s of sources) {
    const d = _dayOf(by[s]);
    if (d && (!best || (later ? d > best : d < best))) best = d;
  }
  return best;
}

/**
 * The days one input of one site was measured (not clipped): from the
 * first day a source of that input reported (firstBySource) to the last
 * (lastBySource, or the site's last event of that kind), widened by its rows
 * holding that input (`rows`: { first, last } days; a flush's site update can
 * trail its rows). The install check stamps the source too: a tracker that
 * passed it is measured from that day. Without a first stamp the span starts
 * at the earliest day known, so a month is never read as fully covered on a
 * guess. null: the input never reported.
 */
function _inputSpan(site, input, rows) {
  const spec = INPUTS[input];
  let from = _stampDay(site && site.firstBySource, spec.sources, false);
  let through = _stampDay(site && site.lastBySource, spec.sources, true);
  const lastEvent = _dayOf(site && site[spec.lastAt]);
  if (lastEvent && (!through || lastEvent > through)) through = lastEvent;
  if (rows) {
    if (!from || rows.first < from) from = rows.first;
    if (!through || rows.last > through) through = rows.last;
  }
  if (!from) from = through;
  if (!through) through = from;
  return from ? { from, through } : null;
}

/** A span clipped to [first, last], or null when it misses those days. */
function _clip(span, first, last) {
  if (!span) return null;
  const f = span.from > first ? span.from : first;
  const t = span.through < last ? span.through : last;
  return f <= t ? { from: f, through: t } : null;
}

function _union(a, b) {
  if (!a) return b;
  if (!b) return a;
  return { from: a.from < b.from ? a.from : b.from, through: a.through > b.through ? a.through : b.through };
}

/** `${siteId}|${input}` -> { first, last }: the days of rows holding that input. */
function _rowSpans(rows) {
  const spans = new Map();
  for (const r of rows || []) {
    for (const input of INPUT_IDS) {
      if (_count(r[INPUTS[input].field]) === 0) continue;
      const key = `${String(r.siteId)}|${input}`;
      const span = spans.get(key);
      if (!span) spans.set(key, { first: r.day, last: r.day });
      else {
        if (r.day < span.first) span.first = r.day;
        if (r.day > span.last) span.last = r.day;
      }
    }
  }
  return spans;
}

/** The UTC day after `day`. */
function _nextDay(day) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
}

/**
 * The runs of GAP_MIN_DAYS or more days in a row on which a site's server
 * tracker sent nothing (C28): no bot hit and no event over the cap. Only days
 * inside the site's server tracker window count (`windows`: siteId ->
 * [{ from, through }], already clipped to the month), so days before a
 * tracker began or after it stopped are coverage, not gaps, and a site with
 * only the visitor tag never has gaps (V3a-2). With `withHost` each gap names
 * its site. Earliest first, at most GAPS_CAP.
 */
function _silentGaps(sites, windows, rows, withHost, refWindows) {
  const active = new Set();
  const referred = new Set();
  for (const r of rows || []) {
    const key = `${String(r.siteId)}|${r.day}`;
    if (_count(r.hits) > 0 || _count(r.capped) > 0) active.add(key);
    if (_count(r.refs) > 0) referred.add(key);
  }
  const gaps = [];
  for (const site of sites) {
    const id = String(site._id);
    const days = new Set();
    for (const w of windows.get(id) || []) for (const d of _daysBetween(w.from, w.through)) days.add(d);
    const tagDays = new Set();
    for (const w of (refWindows && refWindows.get(id)) || []) for (const d of _daysBetween(w.from, w.through)) tagDays.add(d);
    let run = null;
    const close = () => {
      if (run && run.days >= GAP_MIN_DAYS) {
        const gap = withHost ? { from: run.from, through: run.through, host: site.host || null } : { from: run.from, through: run.through };
        // The site measures visitors over the whole gap and none came either:
        // the whole site was quiet (a pause or an outage), so the visitor
        // numbers are not compared either. A tag alone never makes a gap.
        if (run.tagEveryDay && !run.referred) gap.all = true;
        gaps.push(gap);
      }
      run = null;
    };
    for (const d of [...days].sort()) {
      const key = `${id}|${d}`;
      if (active.has(key)) close();
      else if (run && _nextDay(run.through) === d) {
        run.through = d;
        run.days += 1;
        run.tagEveryDay = run.tagEveryDay && tagDays.has(d);
        run.referred = run.referred || referred.has(key);
      } else {
        close();
        run = { from: d, through: d, days: 1, tagEveryDay: tagDays.has(d), referred: referred.has(key) };
      }
    }
    close();
  }
  gaps.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : String(a.host || '').localeCompare(String(b.host || ''))));
  return gaps.slice(0, GAPS_CAP);
}

/**
 * The last day a site's tracker reported anything. The install check
 * stamps lastBySource.<source> but never lastEventAt (it is not counted),
 * and the plugin's test and heartbeat calls stamp lastTestAt / plugin.at
 * (C53: a page cache can answer every bot, so a live plugin may send no
 * event), so a tracker that reported in any of these ways is installed.
 */
function _lastSeenDay(site) {
  let last = _dayOf(site && site.lastEventAt) || _dayOf(site && site.firstEventAt);
  const seen = (value) => {
    const d = _dayOf(value);
    if (d && (!last || d > last)) last = d;
  };
  const by = site && site.lastBySource;
  if (by && typeof by === 'object') for (const value of Object.values(by)) seen(value);
  seen(site && site.lastTestAt);
  seen(site && site.plugin && site.plugin.at);
  return last;
}

/**
 * Why a month has no AI Visits section while sites exist (sites: the
 * workspace's AiVisitSite rows, first: the month's first day):
 *  - 'not_installed': no tracker has ever reported (no event, no check);
 *  - 'not_receiving': tracking stopped before the month began;
 *  - 'no_data': anything else (installed with no traffic yet, tracking
 *    began after the month, or the month's rows are past their retention).
 */
function _missingReason(sites, first) {
  let tracked = false;
  for (const s of sites || []) {
    const last = _lastSeenDay(s);
    if (!last) continue;
    tracked = true;
    if (last < first) return 'not_receiving';
  }
  return tracked ? 'no_data' : 'not_installed';
}

// ─── Section ────────────────────────────────────────────────────

/** A URL path for the public payload: no query or fragment, no control chars, <= 200 chars. */
function _displayPath(path) {
  // eslint-disable-next-line no-control-regex
  let p = String(path || '').split(/[?#]/)[0].replace(/[\u0000-\u001f\u007f]/g, '');
  if (!p) p = '/';
  return p.length > PATH_MAX ? `${p.slice(0, PATH_MAX - 1)}…` : p;
}

/**
 * The busiest content pages of the window, by AI bot visits. A path AI bots
 * were never served (hits minus 4xx and 5xx is 0; status 0 and 3xx count as
 * served) is left out unless AI sent visitors to it, so a path that only
 * ever answered errors (removed URLs, junk paths anyone can request with a
 * bot's name) never reaches a client report (C30). `hits` counts every AI
 * bot visit to the path, errors included: live answers are a part of them,
 * so a row never shows more live answers than visits. Grouped by site and
 * path (C29): the same path on two tracked hosts is two pages, and
 * `withHost` names each row's host.
 */
async function _topPages(sites, window, userBotIds, withHost) {
  const hostOf = new Map(sites.map((s) => [String(s._id), s.host]));
  const field0 = (name) => ({ $ifNull: [`$${name}`, 0] });
  const rows = await AiVisitPage.aggregate([
    {
      $match: {
        siteId: { $in: sites.map((s) => s._id) },
        day: { $gte: window.from, $lte: window.through },
        path: { $ne: OVERFLOW_PATH },
        kind: { $nin: FILE_KINDS },
      },
    },
    {
      $group: {
        _id: { s: '$siteId', p: '$path' },
        hits: { $sum: field0('n') },
        served: { $sum: { $subtract: [field0('n'), { $add: [field0('e4'), field0('e5')] }] } },
        referrals: { $sum: '$rn' },
        answerFetches: {
          $sum: {
            $reduce: {
              input: { $objectToArray: { $ifNull: ['$b', {}] } },
              initialValue: 0,
              in: { $add: ['$$value', { $cond: [{ $in: ['$$this.k', userBotIds] }, '$$this.v', 0] }] },
            },
          },
        },
      },
    },
    { $match: { $or: [{ served: { $gt: 0 } }, { referrals: { $gt: 0 } }] } },
    // Ranked and shown by SERVED hits, so a removed URL that bots keep
    // requesting (404s) never leads the client's list (C30, V3a-3).
    { $sort: { served: -1, referrals: -1, '_id.p': 1, '_id.s': 1 } },
    { $limit: PAGES_CAP },
  ]);
  return (rows || []).map((r) => {
    const hits = Math.max(0, _count(r.served));
    const row = {
      path: _displayPath(r._id && r._id.p),
      hits,
      // Live answer fetches are counted per bot, not per status: never show
      // more of them than the page's served visits (V4-5).
      answerFetches: Math.min(_count(r.answerFetches), hits),
      referrals: _count(r.referrals),
    };
    if (withHost) row.host = hostOf.get(String(r._id && r._id.s)) || null;
    return row;
  });
}

/**
 * The AI Visits section of a monthly report.
 *
 * @param workspaceId
 * @param {string} period 'YYYY-MM'
 * @param {{start: Date, end: Date}} bounds UTC [start, end) of the period
 * @param {object} [opts]
 * @param {boolean} [opts.pages=true] false skips topPages (the deltas only
 *   need the totals of the previous month)
 * @param {Date} [opts.now] retention clock (tests)
 * @param {object} [opts.catalog] a catalog module { BOTS, COMPANIES } (tests)
 * @param {object[]} [opts.sites] the workspace's sites, when already read
 * @returns {Promise<undefined|null|object>} undefined when the workspace has
 *   no tracked site; null when no site's tracking covers the month; else
 *   { sites, hosts, dataFrom, dataThrough, coverage: { bots, refs },
 *     gaps: [{ from, through, host? }], lowerBound, cappedEvents,
 *     crawlerHits, answerFetches, referralVisits, byCompany, byPurpose,
 *     topPages }.
 */
async function aggregateForReport(workspaceId, period, bounds, opts = {}) {
  const sites = Array.isArray(opts.sites) ? opts.sites : await _loadSites(workspaceId);
  if (sites.length === 0) return undefined;

  const now = opts.now instanceof Date ? opts.now : new Date();
  const month = _monthDays(period, bounds);
  // Rows older than the day TTL are gone (or about to go): never count them
  // as a tracked day with nothing seen.
  const keptFrom = _retainedFrom(now, AiVisitDay.DAY_TTL_DAYS || 400);
  const first = keptFrom > month.first ? keptFrom : month.first;
  if (first > month.last) return null;

  const siteIds = sites.map((s) => s._id);
  const dayRows = await AiVisitDay.find({
    workspaceId,
    siteId: { $in: siteIds },
    day: { $gte: first, $lte: month.last },
  })
    .select('siteId day hits refs bots capped')
    .lean();

  // Each input's span per site, clipped to the month (C3); the section's
  // window is their union.
  const rowSpans = _rowSpans(dayRows);
  const covered = [];
  const inputWindow = { bots: null, refs: null };
  // siteId -> its server tracker window in the month. Only that input can
  // show an outage: a running tracker reports AI bots nearly every day, while
  // the visitor tag is quiet whenever no AI assistant sends anyone (V3a-2).
  const botWindows = new Map();
  const refWindows = new Map();
  let window = null;
  for (const site of sites) {
    let any = false;
    for (const input of INPUT_IDS) {
      const w = _clip(_inputSpan(site, input, rowSpans.get(`${String(site._id)}|${input}`)), first, month.last);
      if (!w) continue;
      any = true;
      if (input === 'bots') botWindows.set(String(site._id), [w]);
      else refWindows.set(String(site._id), [w]);
      inputWindow[input] = _union(inputWindow[input], w);
      window = _union(window, w);
    }
    if (any) covered.push(site);
  }
  if (!window) return null;
  // Days in a row a site's server tracker sent nothing (C28): the AI bot
  // numbers are then not compared (V3a-1: never the visitor numbers).
  const gaps = _silentGaps(covered, botWindows, dayRows, sites.length > 1, refWindows);

  const catalog = _indexCatalog(opts.catalog !== undefined ? opts.catalog : _loadCatalog());
  const coveredIds = new Set(covered.map((s) => String(s._id)));
  let hits = 0;
  let answerFetches = 0;
  let refs = 0;
  let cappedEvents = 0;
  const siteHits = new Map();
  const companies = new Map();
  const purposes = new Map(PURPOSES.map((p) => [p, 0]));
  for (const r of dayRows || []) {
    const key = String(r.siteId);
    if (!coveredIds.has(key)) continue;
    const dayHits = _count(r.hits);
    hits += dayHits;
    refs += _count(r.refs);
    cappedEvents += _count(r.capped);
    siteHits.set(key, (siteHits.get(key) || 0) + dayHits);
    for (const [botId, b] of Object.entries(r.bots || {})) {
      const n = _count(b && b.n);
      if (n === 0) continue;
      const { company, purpose } = catalog.bot(botId);
      const row = companies.get(company) || { hits: 0, answerFetches: 0 };
      row.hits += n;
      if (purpose === 'user') {
        row.answerFetches += n;
        answerFetches += n;
      }
      companies.set(company, row);
      if (purpose) purposes.set(purpose, purposes.get(purpose) + n);
    }
  }

  // D5: bot hits come only from server trackers, referral visits only from
  // the visitor tag. An input whose span misses the month was not measured
  // in it (a tag added in November never makes October's referrals 0). Rows
  // holding an input widen its span, so counted rows are always measured.
  const botsMeasured = Boolean(inputWindow.bots);
  const refsMeasured = Boolean(inputWindow.refs);

  const byCompany = botsMeasured
    ? [...companies]
      .map(([id, row]) => ({ id, label: catalog.label(id), hits: row.hits, answerFetches: row.answerFetches }))
      .sort((a, b) => b.hits - a.hits || a.label.localeCompare(b.label))
      .slice(0, COMPANIES_CAP)
    : [];
  const byPurpose = botsMeasured ? PURPOSES.map((purpose) => ({ purpose, hits: purposes.get(purpose) })) : [];

  const hosts = covered
    .map((s) => ({ host: s.host, hits: siteHits.get(String(s._id)) || 0 }))
    .filter((s) => typeof s.host === 'string' && s.host)
    .sort((a, b) => b.hits - a.hits || a.host.localeCompare(b.host))
    .slice(0, HOSTS_CAP)
    .map((s) => s.host);

  // Page rows live 120 days: when some of the window's rows are gone, a
  // list would undercount every page, so none is shown.
  let topPages = [];
  const pagesKeptFrom = _retainedFrom(now, AiVisitPage.PAGE_TTL_DAYS || 120);
  if (opts.pages !== false && window.from >= pagesKeptFrom) {
    topPages = await _topPages(covered, window, catalog.userBotIds(), sites.length > 1);
  }

  return {
    sites: covered.length,
    hosts,
    dataFrom: window.from,
    dataThrough: window.through,
    coverage: { bots: inputWindow.bots, refs: inputWindow.refs },
    gaps,
    lowerBound: true,
    cappedEvents,
    crawlerHits: botsMeasured ? hits : null,
    answerFetches: botsMeasured ? answerFetches : null,
    referralVisits: refsMeasured ? refs : null,
    byCompany,
    byPurpose,
    topPages,
  };
}

/**
 * Why aggregateForReport returned null for this month (the gscReason
 * pattern): 'not_installed' | 'not_receiving' | 'no_data'.
 */
async function aiVisitsReason(workspaceId, period, bounds) {
  const sites = await _loadSites(workspaceId);
  return _missingReason(sites, _monthDays(period, bounds).first);
}

// ─── Month over month ───────────────────────────────────────────

/**
 * True when tracking covered every day of the period (a section, not null).
 * Gaps only stop the AI bot numbers (_inputFullMonth), never the section.
 */
function isFullMonth(section, period) {
  if (!section || typeof section !== 'object') return false;
  const month = _monthDays(period);
  return section.dataFrom === month.first && section.dataThrough === month.last;
}

/**
 * True when a section's span for one input covers the whole month, and for
 * the AI bot input, when no server tracker went quiet for GAP_MIN_DAYS or
 * more days in a row (gaps, C28 and V3a-1). Sections from before per-input
 * coverage carry no `coverage`: their window decides.
 */
function _inputFullMonth(section, input, period) {
  const gaps = section && Array.isArray(section.gaps) ? section.gaps : [];
  if (input === 'bots' && gaps.length > 0) return false;
  if (input === 'refs' && gaps.some((g) => g && g.all === true)) return false;
  const cov = section && section.coverage;
  if (!cov || typeof cov !== 'object' || !(input in cov)) return isFullMonth(section, period);
  const month = _monthDays(period);
  const span = cov[input];
  return Boolean(span) && span.from === month.first && span.through === month.last;
}

/**
 * The change between two sections, only when tracking covered both months
 * in full (a partial month would show a fake rise or drop), per input: a
 * count is compared only when both months measured its input on every day.
 * Never when either month dropped events at the daily cap (a plan change
 * would read as growth: C27). null when nothing compares.
 */
function compareMonths(current, period, previous, prevPeriod) {
  if (!isFullMonth(current, period) || !isFullMonth(previous, prevPeriod)) return null;
  if (_count(current.cappedEvents) > 0 || _count(previous.cappedEvents) > 0) return null;
  const pair = (key, input) => {
    if (!_inputFullMonth(current, input, period) || !_inputFullMonth(previous, input, prevPeriod)) return null;
    const c = current[key];
    const p = previous[key];
    return Number.isFinite(c) && Number.isFinite(p) ? { current: c, previous: p, delta: c - p } : null;
  };
  const out = {
    crawlerHits: pair('crawlerHits', 'bots'),
    answerFetches: pair('answerFetches', 'bots'),
    referralVisits: pair('referralVisits', 'refs'),
  };
  return out.crawlerHits || out.answerFetches || out.referralVisits ? out : null;
}

/** Every 'YYYY-MM-DD' from first to last, both included. */
function _daysBetween(first, last) {
  const out = [];
  for (let t = Date.parse(`${first}T00:00:00Z`), end = Date.parse(`${last}T00:00:00Z`); t <= end; t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * Which inputs can be compared over [first, last] (the previous month's
 * first day to the report month's last day): { bots, refs }. Per input (C3),
 * every site measuring it there must have a span (first report to last
 * report of that input) covering every day from `first` to `last`, so a site
 * or an input added or stopped in between never reads as growth or a drop.
 * Days without bot data inside a span are the gaps rule's job (_silentGaps,
 * read by _inputFullMonth): a single quiet day is a real zero. Any row
 * over the daily cap stops both (C27). An input no site measured there does
 * not compare.
 */
function _comparableInputs(sites, rows, first, last) {
  const none = { bots: false, refs: false };
  if ((rows || []).some((r) => _count(r.capped) > 0)) return none;
  const rowSpans = _rowSpans(rows);
  const out = { ...none };
  for (const input of INPUT_IDS) {
    let measured = 0;
    let whole = true;
    for (const site of sites) {
      const span = _inputSpan(site, input, rowSpans.get(`${String(site._id)}|${input}`));
      if (!_clip(span, first, last)) continue;
      measured += 1;
      if (span.from > first || span.through < last) {
        whole = false;
        break;
      }
    }
    out[input] = measured > 0 && whole;
  }
  return out;
}

/**
 * deltas.aiVisits: the change vs the previous month for a report's section,
 * or null. Compared only when both months are fully tracked (every day, no
 * bot gaps: _inputFullMonth), neither month hit the daily cap, and, per input, every
 * site measuring it covers both months whole (_comparableInputs). Reads the
 * two months' day rows only (no page rows). `opts` as aggregateForReport.
 */
async function comparePreviousMonth(workspaceId, current, period, opts = {}) {
  if (!isFullMonth(current, period)) return null;
  if (_count(current.cappedEvents) > 0) return null;
  const prevPeriod = _previousPeriod(period);
  const cur = _monthDays(period);
  const prev = _monthDays(prevPeriod);
  const sites = await _loadSites(workspaceId);
  if (sites.length === 0) return null;
  const rows = await AiVisitDay.find({
    workspaceId,
    siteId: { $in: sites.map((s) => s._id) },
    day: { $gte: prev.first, $lte: cur.last },
  })
    .select('siteId day hits refs capped')
    .lean();
  const comparable = _comparableInputs(sites, rows, prev.first, cur.last);
  if (!comparable.bots && !comparable.refs) return null;
  const previous = await aggregateForReport(workspaceId, prevPeriod, null, { ...opts, sites, pages: false });
  const out = compareMonths(current, period, previous, prevPeriod);
  if (!out) return null;
  if (!comparable.bots) {
    out.crawlerHits = null;
    out.answerFetches = null;
  }
  if (!comparable.refs) out.referralVisits = null;
  return out.crawlerHits || out.answerFetches || out.referralVisits ? out : null;
}

module.exports = {
  aggregateForReport,
  aiVisitsReason,
  comparePreviousMonth,
  isFullMonth,
  compareMonths,
  PURPOSES,
  // Exposed for unit tests (pure).
  _displayPath,
  _missingReason,
  _retainedFrom,
  _indexCatalog,
};
