'use strict';

/**
 * What a full report reads from a month's snapshot, as dotted paths (a parent
 * path covers everything under it; lists are walked, so "deep.gsc.pages.path"
 * is the path of every page). services/reportReads.js turns a report into the
 * paths it needs: nothing else of `data.deep`, Google Analytics and the typed
 * numbers reaches a client link.
 *
 * FINDING_READS is the twin of FINDING_READS in the frontend's
 * components/report-builder/findings.ts: what the sentences behind
 * {{headline_<topic>}} and {{reading_<topic>}} read. The page writes them again
 * from the data that crossed, so a missing path changes a sentence and an extra
 * one tells a client more than the report does. tests/reportDeepPublic.test.js
 * compares the two lists.
 *
 * Money: a sentence that prints revenue reads it (`leads`, `focus`, and
 * `summary`, `brief` and `watch`, which must name a fall in revenue; `goals`
 * when a goal is a revenue goal). Every other path here has no money in it.
 */

const GSC_TOTALS = ['gsc.clicks', 'gsc.impressions', 'gsc.avgPosition', 'gsc.approximate', 'gsc.range', 'gsc.dataThrough', 'gsc.history', 'deltas.gsc', 'deltas.gscComparison', 'deep.gsc.months'];
const GA4_BASE = ['ga4.status', 'ga4.dataThrough'];
const AI_RATE = ['tracker.latest', 'tracker.baseline', 'tracker.engines', 'deltas.tracker', 'deltas.trackerComparison', 'deep.ai.months', 'deep.ai.engines'];
const CHANNEL_SESSIONS = ['deep.ga4.channels.channel', 'deep.ga4.channels.sessions', 'deep.ga4.channels.previous.sessions'];
const MONEY = ['ga4.revenue', 'ga4.currency', 'ga4.previous.revenue', 'manual', 'manualPrevious'];
const PLAN = ['deep.opportunities', 'deep.opportunityTotals', 'opportunities', 'tracker.promptSuggestions', 'tracker.promptsDetail', 'tracker.highlights', 'tracker.engines', 'gsc.clicks', 'gsc.approximate', 'gsc.dataThrough', 'deep.gsc.pages'];
// The summary names the largest fall of the month, so it looks where `watch` looks.
const SUMMARY = [
  ...GSC_TOTALS, 'deep.gsc.pages', 'deep.gsc.pageMoves', 'deep.gsc.queries',
  ...GA4_BASE, 'ga4.sessions', 'ga4.keyEvents', 'ga4.previous.sessions', 'ga4.previous.keyEvents',
  ...CHANNEL_SESSIONS, 'deep.ga4.channels.keyEvents', 'deep.ga4.channels.previous.keyEvents',
  ...MONEY, ...AI_RATE,
];

const FINDING_READS = {
  summary: SUMMARY,
  brief: SUMMARY,
  // The gains on the same ground as the falls. It never reads which page led to key events.
  wins: [
    ...GSC_TOTALS, 'deep.gsc.pages', 'deep.gsc.pageMoves', 'deep.gsc.queries',
    ...GA4_BASE, 'ga4.sessions', 'ga4.keyEvents', 'ga4.previous.sessions', 'ga4.previous.keyEvents', ...CHANNEL_SESSIONS,
    'manual.leads', 'manualPrevious.leads', ...AI_RATE,
  ],
  // And a rival ahead or questions without the client, when nothing fell.
  watch: [...SUMMARY, 'tracker.competitors', 'tracker.competitorsOther', 'tracker.funnel'],
  year: [...GSC_TOTALS, ...GA4_BASE, 'ga4.keyEvents', 'deep.ga4.months.period', 'deep.ga4.months.partial', 'deep.ga4.months.keyEvents', 'deep.ai.months'],
  search: [...GSC_TOTALS, 'deep.gsc.pages', 'deep.gsc.pageMoves'],
  traffic: [
    ...GA4_BASE, 'ga4.sessions', 'ga4.keyEvents', 'ga4.previous.sessions', 'ga4.previous.keyEvents',
    'deep.ga4.months.period', 'deep.ga4.months.sessions', ...CHANNEL_SESSIONS,
  ],
  leads: [
    ...GA4_BASE, 'ga4.sessions', 'ga4.keyEvents', 'ga4.revenue', 'ga4.currency',
    'ga4.previous.sessions', 'ga4.previous.keyEvents', 'ga4.previous.revenue',
    'deep.ga4.channels.channel', 'deep.ga4.channels.keyEvents', 'deep.ga4.channels.previous.keyEvents',
    'deep.ga4.ai.keyEvents', 'deep.ga4.ai.previous.keyEvents', 'manual', 'manualPrevious',
  ],
  queries: ['gsc.clicks', 'gsc.approximate', 'gsc.dataThrough', 'gsc.topQueries', 'deep.gsc.queries', 'deep.gsc.brand.shownShare'],
  // Without a search close to page one: the questions no engine names the client for.
  opportunity: ['deep.opportunities', 'deep.opportunityTotals', 'opportunities', 'tracker.funnel', 'tracker.promptsDetail'],
  pages: [
    ...GSC_TOTALS, 'deep.gsc.pages', ...GA4_BASE,
    'deep.ga4.landingPages.path', 'deep.ga4.landingPages.keyEvents', 'deep.ga4.landingPages.previous.keyEvents',
  ],
  brand: ['gsc.clicks', 'gsc.approximate', 'gsc.dataThrough', 'deep.gsc.brand'],
  ai: AI_RATE,
  engines: ['tracker.engines', 'tracker.baseline', 'deltas.tracker', 'deltas.trackerComparison', 'deep.ai.months', 'deep.ai.engines'],
  rivals: ['tracker.competitors', 'tracker.competitorsOther', 'tracker.latest', 'tracker.baseline', 'deltas.tracker', 'deep.ai.months'],
  questions: ['tracker.funnel', 'tracker.promptsDetail'],
  sources: ['tracker.sources', 'tracker.engines', 'tracker.baseline', 'deltas.tracker', 'deep.ai.months', 'deep.ai.engines'],
  google_ai: ['gsc.clicks', 'gsc.approximate', 'gsc.dataThrough', 'deep.gsc.ai'],
  ai_visits: [
    ...GA4_BASE, 'ga4.aiSessions', 'ga4.previous.aiSessions',
    'deep.ga4.ai.keyEvents', 'deep.ga4.ai.previous.keyEvents', 'deep.ga4.assistants',
    'aiVisits.crawlerHits', 'aiVisits.answerFetches', 'aiVisits.referralVisits', 'aiVisits.dataFrom', 'aiVisits.dataThrough', 'deltas.aiVisits',
  ],
  content: ['content', 'deltas.content', 'deep.work.published', 'deep.work.updated'],
  // Without results of older work it says what `content` says.
  work: ['content', 'deltas.content', 'deep.work'],
  // And the number of every goal of the report (reportReads.js adds them).
  goals: ['gsc', 'tracker', 'content', 'deltas.content'],
  next: PLAN,
  next_ai: ['deep.opportunities', 'deep.opportunityTotals', 'opportunities', 'tracker.promptSuggestions', 'tracker.promptsDetail', 'tracker.highlights', 'tracker.engines', 'tracker.funnel'],
  plan: PLAN,
  approve: PLAN,
  focus: [...GA4_BASE, 'ga4.keyEvents', ...MONEY, 'gsc.clicks', 'gsc.approximate', 'gsc.dataThrough', 'tracker.latest'],
  facts: PLAN,
  count_check: [...GA4_BASE, 'ga4.keyEvents', 'gsc.dataThrough', 'tracker.engines'],
  moves: ['gsc.clicks', 'gsc.approximate', 'gsc.dataThrough', 'deep.gsc.pages'],
  ai_short: [...AI_RATE, 'tracker.competitors', 'tracker.competitorsOther'],
  ai_pages: ['aiVisits.topPages', 'aiVisits.crawlerHits', 'aiVisits.dataFrom', 'aiVisits.dataThrough', 'tracker.citationsWon', 'tracker.citationsWonCut', ...GSC_TOTALS, 'deep.gsc.pages', 'deep.gsc.pageMoves', ...GA4_BASE, 'deep.ga4.landingPages.path', 'deep.ga4.landingPages.keyEvents', 'deep.ga4.landingPages.previous.keyEvents'],
};

/* ── Numbers and lists of the full report widgets ─────────────────────────── */

const ENGINES = ['deep.ai.months', 'deep.ai.engines'];
const monthOf = (source, field) => [`deep.${source}.months.period`, `deep.${source}.months.${field}`];
const organic = (month, field) => [
  ...GA4_BASE, ...monthOf('ga4', month),
  `deep.ga4.organic.${field}`, `deep.ga4.organic.previous.${field}`, `deep.ga4.organic.lastYear.${field}`,
];
const visitsFromAi = (field) => [...GA4_BASE, `deep.ga4.ai.${field}`, `deep.ga4.ai.previous.${field}`];
const googleAi = ['deep.gsc.ai.clicks', 'deep.gsc.ai.impressions', 'deep.gsc.ai.previous'];
const ga4 = (field) => [...GA4_BASE, `ga4.${field}`, ...monthOf('ga4', field)];

/** One number with the months behind it: statStrip, trend, goalTable and the table of numbers. */
const METRIC_READS = {
  'gsc.clicks': ['deep.gsc.months'],
  'gsc.impressions': ['deep.gsc.months'],
  'gsc.ctr': ['deep.gsc.months'],
  'gsc.position': ['deep.gsc.months'],
  'gsc.aiClicks': googleAi,
  'gsc.aiImpressions': googleAi,
  'ga4.sessions': ga4('sessions'),
  'ga4.users': ga4('users'),
  'ga4.keyEvents': ga4('keyEvents'),
  'ga4.revenue': ga4('revenue'),
  'ga4.aiSessions': ga4('aiSessions'),
  'ga4.organicSessions': organic('organicSessions', 'sessions'),
  'ga4.organicKeyEvents': organic('organicKeyEvents', 'keyEvents'),
  'ga4.organicRevenue': organic('organicRevenue', 'revenue'),
  'ga4.aiKeyEvents': visitsFromAi('keyEvents'),
  'ga4.aiRevenue': visitsFromAi('revenue'),
  'ai.visibility': ENGINES,
  'ai.mentionRate': ENGINES,
  'ai.shareOfVoice': ENGINES,
  'ai.linkRate': ENGINES,
  'ai.citationRate': ENGINES,
  'ai.averageRank': ENGINES,
  'ai.answers': ENGINES,
  'ai.scans': ENGINES,
  'content.published': ['deep.work.published'],
};

/**
 * `<field>` stands for the number the block shows. `#near`: of the months only
 * the report month, the month before and the same month last year, because no
 * more is drawn.
 */
const ga4Rows = (list, name) => [...GA4_BASE, `deep.ga4.${list}.${name}`, `deep.ga4.${list}.<field>`, `deep.ga4.${list}.previous.<field>`];

/** The rows behind a dataset, for the charts and for the table. */
const DATASET_READS = {
  'gsc.queries': ['deep.gsc.queries', 'deep.gsc.counts.queries', 'deep.gsc.months'],
  'gsc.pages': ['deep.gsc.pages', 'deep.gsc.counts.pages', 'deep.gsc.months'],
  'gsc.nearPageOne': ['deep.opportunities', 'deep.opportunityTotals'],
  'gsc.aiPages': ['deep.gsc.ai'],
  'gsc.devices': ['deep.gsc.devices', 'deep.gsc.months'],
  'gsc.countries': ['deep.gsc.countries', 'deep.gsc.months'],
  'gsc.brand': ['deep.gsc.brand', 'deep.gsc.months'],
  'ga4.channels': [...ga4Rows('channels', 'channel'), 'deep.ga4.months.period', 'deep.ga4.months.<field>#near'],
  'ga4.landingPages': [...ga4Rows('landingPages', 'path'), 'deep.ga4.counts.landingPages', 'deep.ga4.organic.<field>', 'deep.ga4.organic.previous.<field>'],
  'ga4.assistants': [...ga4Rows('assistants', 'id'), 'deep.ga4.assistants.label'],
  'ai.engines': ENGINES,
  'work.published': ['deep.work.published', 'deep.gsc.pages'],
  'work.results': ['deep.work.results'],
  'pages.joined': ['deep.gsc.pages', 'deep.gsc.ai.pages', ...GA4_BASE, 'deep.ga4.landingPages.path', 'deep.ga4.landingPages.<field>'],
  months: ['deep.gsc.months', 'deep.ai.months', ...GA4_BASE, 'deep.ga4.months.period', 'deep.ga4.months.<field>'],
  // The numbers of the table itself (METRIC_READS), see TABLE_METRICS.
  periods: [],
};

/**
 * The Analytics numbers of a table: always there, and those of its own columns
 * when the agency picked none. The frontend's detailRows.ts picks the same.
 */
const TABLE_FIELDS = {
  'ga4.channels': { always: ['sessions'], own: ['keyEvents', 'revenue'] },
  'ga4.landingPages': { always: ['sessions'], own: ['keyEvents', 'revenue'] },
  'ga4.assistants': { always: ['sessions'], own: ['keyEvents'] },
  'pages.joined': { always: ['sessions'], own: ['keyEvents'] },
  months: { always: ['sessions'], own: ['keyEvents'] },
};
/** The numbers of a table of numbers where the agency picked none. */
const TABLE_METRICS = ['gsc.clicks', 'gsc.impressions', 'gsc.position', 'ga4.organicSessions', 'ga4.keyEvents', 'ga4.revenue', 'ai.mentionRate'];

/** The list of sources names what the report used, with how many answers and articles. */
const SOURCE_LIST_READS = {
  // Of how many websites the lists are.
  google: ['deep.gsc.sites'],
  analytics: GA4_BASE,
  bing: ['bing.status', 'bing.dataThrough'],
  ai: ['deep.ai.months.period', 'deep.ai.months.answers', 'deep.ai.months.scans', 'deep.ai.engines'],
  content: ['deep.work.published', 'deep.work.updated'],
};

const ACTION_READS = {
  // The plan starts with the page that lost most clicks. The plan of a report about AI answers does not.
  next: ['deep.opportunities', 'deep.gsc.pages'],
  nextAi: ['deep.opportunities'],
  // As columns it is a plan of three months, which ends with the numbers to look at again.
  columns: [...GA4_BASE, 'ga4.keyEvents', 'manual.leads'],
  // Each article with the clicks of its page.
  done: ['deep.work', 'deep.gsc.pages'],
};

module.exports = {
  FINDING_READS, METRIC_READS, DATASET_READS, TABLE_FIELDS, TABLE_METRICS, SOURCE_LIST_READS, ACTION_READS,
};
