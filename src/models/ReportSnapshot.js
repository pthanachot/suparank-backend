const mongoose = require('mongoose');

/**
 * Monthly workspace performance report (Phase 14).
 *
 * One snapshot per {workspaceId, period} — regeneration upserts in place
 * (idempotent). `data` is a denormalized, display-ready aggregate built by
 * reportService.generateSnapshot from Content, AiTracker/AiTrackerScan,
 * GscPeriodStat (Site.snapshotStats only as the approximate fallback),
 * ContentOutcome, Opportunity, the AI Visits rollups (AiVisitSite,
 * AiVisitDay, AiVisitPage) and earlier snapshots of the same workspace
 * (gsc.history gap fill). Report generation calls no external API except
 * GA4 and Bing (crq M13: ga4 / bing below, one property / site per
 * workspace, failures land as a status) and Google for `deep` (at most 15
 * seconds, a part that fails is null); the rest is read from Mongo.
 *
 * data shape:
 *   {
 *     workspaceName,
 *     reportTitle,  // cover title: a workspace name the user chose, else the
 *                   // monitored brand(s): "A", "A and B", "A, B and C".
 *                   // Older snapshots may lack it (re-derived on read).
 *     content: null | { total, createdInPeriod, avgScore, scoredCount,
 *                       topContent: [{ contentNumber, title, score, wordCount }] },  // ≤10
 *     tracker: null | { monitors, scansInPeriod,
 *                       latest: null | { visibility, mentionRate, shareOfVoice, scannedAt },
 *                       monitorsDetail: [{ name, domain, brandName?, scansInPeriod,
 *                         latest: null | { visibility, mentionRate, shareOfVoice, scannedAt } }],
 *                       // Phase 3 enrichment — keys ABSENT when no monitor has a scan.
 *                       // All bounded: prompts ≤60 rows, competitors ≤1+10, citations ≤50,
 *                       // highlights ≤3 (one per kind), excerpts ±200 chars, never full answers.
 *                       engines?: [{ platformId, prompts, mentioned, cited, visibility }],
 *                       funnel?: { prompts, mentioned, cited },   // prompt-level: named vs linked
 *                       competitors?: [{ name, mentions, citations, visibility, isOwn }],
 *                       // One row per page, the most linked first; answers = how many AI
 *                       // answers link to it (absent on older snapshots, which hold the
 *                       // first 10 addresses). citationsWonCut: there are more pages.
 *                       citationsWon?: [{ url, prompt, platformId, answers }],
 *                       citationsWonCut?: true,
 *                       highlights?: [{ kind: 'win'|'competitor'|'absence', prompt,
 *                                       platformId, excerpt, competitor? }],
 *                       // unnamed: questions for which no engine names the brand. position
 *                       // is scaled to 1..10 for the score; rank is the place of rankTotal.
 *                       // instead: the rival named first in most of the answers without the
 *                       // brand (null: none is named; absent on older snapshots).
 *                       promptsDetail?: { totalTracked, unnamed, rows: [{ prompt, monitor?, visibility,
 *                         engines: [{ platformId, mentioned, cited, position, rank, rankTotal }],
 *                         instead?: null | { name, answers } }] },
 *                       // Phase 4 — every trend point is a REAL scan (no synthetic
 *                       // zeros for scanless gaps); baseline = last pre-period scan,
 *                       // flagged in trend and merged for delta anchoring. ≤31
 *                       // points/monitor (true count in monitorsDetail.scansInPeriod).
 *                       baseline?: { visibility, mentionRate, shareOfVoice, scannedAt,
 *                                    engines?: [{ platformId, prompts, mentioned, cited }] (v2) },
 *                       trend?: [{ monitor?, date, visibility, mentionRate, shareOfVoice,
 *                                  citationRate, sentiment, baseline?: true }],
 *                       // ≤3 AI-visibility actions, each naming the prompt and holding
 *                       // "Next step:". Deterministic, built from the stored answers.
 *                       promptSuggestions?: [string],
 *                       // Report builder: the domains the answers cite. Hostnames only,
 *                       // never URLs; a domain counts once per answer. isOwn uses the
 *                       // citationsWon matcher. Top 10 by answers, then own domains
 *                       // outside them (≤3). Absent when no answer cited anything.
 *                       sources?: { answersWithSources, totalAnswers,
 *                                   rows: [{ domain, answers, prompts, engines: [platformId],
 *                                            isOwn }] } },
 *     gsc:     null | { sites, clicks, impressions, avgCtr, avgPosition, updatedAt,
 *                       // avgCtr and avgPosition are weighted by impressions (Sites
 *                       // fix W7; a 0-impression site weighs nothing). Snapshots made
 *                       // before that change averaged every site and lack the flag;
 *                       // gsc.history reads it to keep one formula per series. A
 *                       // boolean about the formula only, so it is safe on the public
 *                       // payload (gsc passes whole).
 *                       ratesWeighted?: true,
 *                       dataThrough?: 'YYYY-MM-DD',  // period path: min complete
 *                                                    // coverage across sites
 *                       topQueries?: [{ query, clicks, impressions, ctr, position }],
 *                       approximate?: true,  // true = snapshotStats fallback,
 *                                            // NOT period-scoped data
 *                       // Report builder: ≤12 months ending at the period, ascending,
 *                       // only when NOT approximate. Each month reduces its period rows
 *                       // like the headline (same row rules; sums; ctr/position weighted
 *                       // by impressions); the last point is the headline.
 *                       // A month comes from that month's earlier snapshot (period
 *                       // numbers only) when it has no rows, or when that snapshot
 *                       // counted more sites than the month has rows now. Such a point
 *                       // keeps ctr/position only when that snapshot has
 *                       // ratesWeighted or one site; else both are null (no
 *                       // data). A month with neither is absent, never a zero.
 *                       // partial: the month's data ends before its last day.
 *                       history?: [{ period, clicks, impressions, ctr: number|null,
 *                                    position: number|null, partial?: true }] },
 *     // AI Visits (services/aiVisitReportService): first-party counts of AI
 *     // bots reading the tracked sites and of visitors AI assistants sent.
 *     // Key ABSENT when the workspace tracks no site; null when no site's
 *     // tracking covers a day of the month (aiVisitsReason says why).
 *     // dataFrom..dataThrough: the days tracking covered (a partial month
 *     // is labelled). A count is null when that input was never measured
 *     // (no server tracker: crawlerHits/answerFetches; no visitor tag:
 *     // referralVisits), never 0. Display safe and bounded: host names,
 *     // company labels, URL paths only (no query, ≤200 chars), counts.
 *     aiVisits?: null | { sites, hosts: [host] (≤5), dataFrom: 'YYYY-MM-DD',
 *                         dataThrough: 'YYYY-MM-DD', lowerBound: true,
 *                         crawlerHits: number|null, answerFetches: number|null,
 *                         referralVisits: number|null,
 *                         byCompany: [{ id, label, hits, answerFetches }],  // ≤8
 *                         byPurpose: [{ purpose: 'user'|'search'|'agent'|'training',
 *                                       hits }],
 *                         // per input: the days it was measured (null: never)
 *                         coverage: { bots: { from, through }|null, refs: { from, through }|null },
 *                         cappedEvents: number,   // events the daily cap dropped
 *                         // runs of 3+ days with no data inside a covered window
 *                         gaps: [{ from, through, host? }],  // ≤10, earliest first
 *                         // hits = every AI hit on the path; error-only paths are left
 *                         // out; host only when the workspace tracks several sites
 *                         topPages: [{ path, host?, hits, answerFetches, referrals }] },  // ≤10
 *     aiVisitsReason?: 'not_installed'|'not_receiving'|'no_data',  // only with aiVisits null
 *     outcomes: null | { deltas: [{ title, contentNumber, positionDelta, clicksDelta,
 *                                   scoreDelta }] },  // ≤20; current state, not
 *                                                     // bounded by the period
 *     opportunities: null | [{ source: 'ai_citation_gap'|'gsc_striking',
 *                              query, page, potentialClicks }],  // ≤3, AEO gaps first;
 *                                                                // SEO rows only with gsc
 *     deltas: null | {  // vs previous period; each side only when real
 *       tracker: null | { visibility|mentionRate|shareOfVoice:
 *                           { current, previous, delta } },
 *       gsc:     null | { clicks|impressions: { current, previous, delta } },
 *       content: null | { createdInPeriod: { current, previous, delta } },
 *       // only when every tracked site covered every day of both months;
 *       // a count either month did not measure is null
 *       aiVisits?: { crawlerHits|answerFetches|referralVisits:
 *                      null | { current, previous, delta } } },
 *     // crq M13 (reportService._aggregateGa4 / _aggregateBing). Read from the
 *     // providers' APIs when the report is generated (the only sources that
 *     // are). Key absent on older snapshots; null when no site of the
 *     // workspace is linked. A number is null unless the provider answered
 *     // for it (never a 0 that was not measured). dataThrough: last day read.
 *     ga4?: null | { status: 'ok'|'not_connected'|'no_property'|'needs_reconnect'|'error',
 *                    propertyName, sessions, users, keyEvents, revenue (null: no
 *                    revenue tracked), currency, aiSessions, dataThrough,
 *                    previous: null | { sessions, users, keyEvents, revenue, aiSessions } },
 *     bing?: null | { status, clicks, impressions, dataThrough,
 *                     previous: null | { clicks, impressions } },
 *     // crq M13: typed-in values of the month, shared by every report of the
 *     // workspace. Set one field at a time by PUT .../manual-values (read
 *     // whole through presentReportData: currency defaults to 'USD');
 *     // carried across regenerates like the commentary.
 *     manual?: { leads: number|null, revenue: number|null, currency, updatedAt },
 *     // The month before's manual values; absent when it has none. Filled at
 *     // generation, refreshed when the month before is saved.
 *     manualPrevious?: { leads, revenue, currency },
 *     // The detail behind the full reports (services/reportDeep.js). Absent on
 *     // older snapshots: a refresh of the month brings it. A part is null when
 *     // its source is not connected or did not answer; a list inside a part is
 *     // null when only that list failed, [] when there is nothing in it. A
 *     // failed part or list keeps what an earlier refresh of the month stored.
 *     // `previous` is the month before; for Search Console in a month that is
 *     // not over it is the same first days of it.
 *     // Reaches a client link only through reportReads.pickDeep.
 *     deep?: { v: 1,
 *       gsc: null | { months: [{ period, clicks, impressions, ctr, position, partial? }] (≤16),
 *                     daily: [{ date, clicks, impressions }],
 *                     queries: [{ query, clicks, impressions, ctr, position, previous, brand }] (≤60),
 *                     pages: [{ path, url, clicks, impressions, ctr, position, previous }] (≤60),
 *                     devices, countries: [{ key, label, clicks, impressions, previous }] (10 countries + 'rest'),
 *                     brand: null | { branded, other: { clicks, impressions, previous }, shownShare: 0..1 },
 *                     ai: null | { clicks, impressions, previous, pages: [{ path, clicks, impressions }] (≤25) },
 *                     sites?: { counted, of } },
 *       ga4: null | { currency, months: [{ period, sessions, users, keyEvents, revenue, organicSessions,
 *                       organicKeyEvents, organicRevenue, aiSessions }] (≤14),
 *                     channels: [{ channel, sessions, keyEvents, revenue, previous }],
 *                     landingPages: [{ path, sessions, keyEvents, revenue, previous, clicks }] (≤25, Organic Search),
 *                     assistants: [{ id, label, sessions, keyEvents, previous }],
 *                     organic: { sessions, keyEvents, revenue, orders, previous, lastYear },
 *                     ai: { sessions, keyEvents, revenue, previous } },
 *       ai: null | { months: [{ period, visibility, mentionRate, shareOfVoice, linkRate, averageRank, answers, scans, break? }] (≤14),
 *                    engines: [{ platformId, answers, named, linked, previous }] },
 *       work: null | { published: [{ title, url, date }], updated: number|null,
 *                      results: [{ title, url, positionBefore, positionAfter, clicksBefore, clicksAfter }] },
 *       opportunities: null | [{ source, query, page, position, impressions, potentialClicks }] (≤12),
 *       health: null | { asOf, pages, errors, redirects, noindex } },
 *     commentary?: string,  // Phase 5 — freelancer-written narrative, ≤1500
 *                           // chars, plain text. Edited via the commentary-only
 *                           // $set path (never re-aggregates a past period);
 *                           // full regenerates carry it forward.
 *     sourceErrors?: [{ source, error }]   // present only when a source failed:
 *                                          // content, tracker, gsc, gsc_history,
 *                                          // aiVisits, outcomes, opportunities,
 *                                          // deltas, ga4, bing, deep.
 *                                          // gsc_history, ga4, bing and deep are
 *                                          // builder-only: the public payload's
 *                                          // sourcesUnavailable leaves them out
 *                                          // (classic layout).
 *   }
 */
const reportSnapshotSchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
      index: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
      index: true,
    },
    // Calendar month, e.g. '2026-06'
    period: {
      type: String,
      required: true,
      match: /^\d{4}-(0[1-9]|1[0-2])$/,
    },
    generatedAt: { type: Date, default: Date.now },
    // Set once the monthly cron has sent this report's emails. The cron's
    // dedupe key is "snapshot exists AND reportEmailedAt set" — so a snapshot
    // generated manually (or a crash between generate and email) still gets
    // its monthly email on the next cron run, and re-runs never double-send.
    reportEmailedAt: { type: Date, default: null },
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

// One report per workspace per month — regeneration upserts
reportSnapshotSchema.index({ workspaceId: 1, period: 1 }, { unique: true });

module.exports = mongoose.model('ReportSnapshot', reportSnapshotSchema);
