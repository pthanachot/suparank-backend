/**
 * Newsletter list growth: where site signups come from and how many confirm.
 *
 * Every site form posts a source label "placement:/path" (components/newsletter
 * signup.ts sourceLabel on the frontend), e.g. "footer:/pricing",
 * "popup:/features/editor", "inline:/pricing", "newsletter-page:/newsletter".
 * subscriberService.subscribe stores it as `sourceDetail` with `source: 'site'`
 * when it CREATES the subscriber. A returning (previously unsubscribed) address
 * keeps its first sourceDetail and createdAt, so these stats count NEW
 * addresses from the site, attributed to the form that first collected them.
 *
 * "Confirmed" = the address reached `subscribed` at least once (subscribedAt or
 * confirmedAt set; with double opt-in off that is immediate). An address that
 * confirmed and later left still counts as confirmed, and also counts in
 * `unsubscribedSince`.
 *
 * It also reports the SupaRank accounts the newsletter brought in over the same
 * window (`accounts`), counted from the anonymous campaign tag on the account
 * and never by matching a subscriber to a user. See accountStats below.
 *
 * Read-only. Admin route: GET /api/admin/newsletter/growth?days=7|30|90.
 */
const NewsletterSubscriber = require('../../models/NewsletterSubscriber');

const ALLOWED_DAYS = [7, 30, 90];
const DEFAULT_DAYS = 30;
const TOP_PAGES = 15;
const TOP_ACCOUNT_CAMPAIGNS = 5;
const DAY_MS = 86400000;
const PATH_MAX = 200;
// The forms the site actually renders (frontend `placement` props). The label
// is free text that anyone can POST to the public /subscribe route, so any
// other head is grouped as 'other': a spoofed label can never become its own
// row, and the placement table stays a handful of rows.
const KNOWN_PLACEMENTS = ['footer', 'popup', 'inline', 'newsletter-page', 'archive-issue', 'confirm-retry'];

function httpError(status, message, code) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  return e;
}

/** `days` query value -> 7 | 30 | 90. Missing -> 30; anything else -> 400. */
function parseDays(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_DAYS;
  const n = Number(raw);
  if (!ALLOWED_DAYS.includes(n)) throw httpError(400, 'days must be 7, 30 or 90', 'invalid_days');
  return n;
}

/**
 * "popup:/features/editor" -> { placement: 'popup', path: '/features/editor' }.
 * Older or hand-made labels: "footer" -> { placement: 'footer', path: '' },
 * "/pricing" -> { placement: 'unknown', path: '/pricing' }, '' -> unknown.
 * A head that is not one of KNOWN_PLACEMENTS -> 'other' ("partner:/x" ->
 * { placement: 'other', path: '/x' }).
 *
 * This is the reference for the same split done inside Mongo by
 * `labelStages()` (signupStats groups on the normalized keys, so its result
 * size never depends on how many distinct labels exist). growth.test.js
 * checks the two agree.
 */
function parseSourceDetail(detail) {
  const s = String(detail || '').trim();
  if (!s) return { placement: 'unknown', path: '' };
  if (s.startsWith('/')) return { placement: 'unknown', path: cleanPath(s) };
  const i = s.indexOf(':');
  const head = (i === -1 ? s : s.slice(0, i)).toLowerCase();
  const tail = i === -1 ? '' : s.slice(i + 1);
  return { placement: placementOf(head), path: tail.startsWith('/') ? cleanPath(tail) : '' };
}

function placementOf(head) {
  if (!head) return 'unknown';
  return KNOWN_PLACEMENTS.includes(head) ? head : 'other';
}

/** Drop a query or fragment and a trailing slash (but keep "/"). */
function cleanPath(p) {
  let out = String(p).split(/[?#]/)[0].slice(0, PATH_MAX);
  if (out.length > 1) out = out.replace(/\/+$/, '') || '/';
  return out;
}

/**
 * Aggregation stages that add `placement` and `path` to each subscriber,
 * exactly as parseSourceDetail(sourceDetail) would.
 */
function labelStages() {
  const firstChar = (expr) => ({ $substrCP: [expr, 0, 1] });
  const rest = 1000000;
  // cleanPath: cut at ? or #, cap the length, strip trailing slashes but keep "/".
  const cleanPathExpr = (expr) => ({
    $let: {
      vars: {
        c: {
          $substrCP: [
            { $arrayElemAt: [{ $split: [{ $arrayElemAt: [{ $split: [expr, '?'] }, 0] }, '#'] }, 0] },
            0,
            PATH_MAX,
          ],
        },
      },
      in: {
        $cond: [
          { $gt: [{ $strLenCP: '$$c' }, 1] },
          { $let: { vars: { t: { $rtrim: { input: '$$c', chars: '/' } } }, in: { $cond: [{ $eq: ['$$t', ''] }, '/', '$$t'] } } },
          '$$c',
        ],
      },
    },
  });
  return [
    {
      $addFields: {
        _label: { $trim: { input: { $toString: { $ifNull: ['$sourceDetail', ''] } } } },
      },
    },
    {
      $addFields: {
        _isPath: { $eq: [firstChar('$_label'), '/'] },
        _colon: { $indexOfCP: ['$_label', ':'] },
      },
    },
    {
      $addFields: {
        _head: {
          $cond: [
            '$_isPath',
            '',
            { $toLower: { $cond: [{ $eq: ['$_colon', -1] }, '$_label', { $substrCP: ['$_label', 0, { $max: ['$_colon', 0] }] }] } },
          ],
        },
        _tail: {
          $cond: [
            '$_isPath',
            '$_label',
            { $cond: [{ $eq: ['$_colon', -1] }, '', { $substrCP: ['$_label', { $add: ['$_colon', 1] }, rest] }] },
          ],
        },
      },
    },
    {
      $addFields: {
        placement: {
          $switch: {
            branches: [
              { case: { $eq: ['$_head', ''] }, then: 'unknown' },
              { case: { $in: ['$_head', KNOWN_PLACEMENTS] }, then: '$_head' },
            ],
            default: 'other',
          },
        },
        path: { $cond: [{ $eq: [firstChar('$_tail'), '/'] }, cleanPathExpr('$_tail'), ''] },
      },
    },
  ];
}

const rate = (num, den) => (den > 0 ? num / den : null);

/** First UTC day of a `days`-day window that ends today (today included). */
function windowStart(days, now = new Date()) {
  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);
  return new Date(today.getTime() - (days - 1) * DAY_MS);
}

/**
 * SupaRank accounts the newsletter brought in, in the same window.
 *
 * Counted from `User.acquisition`, the anonymous campaign tag a click carried
 * into the browser (services/newsletter/attribution.js). The two lists are
 * never joined: no email ever moves between a subscriber and a user, and this
 * reads only the campaign id on the account.
 *
 * It is a FLOOR, not a total. The browser only remembers the campaign when the
 * reader accepted analytics cookies, so every refusal is an account we cannot
 * see. The Growth tab says so in those words.
 *
 * -> { total, topCampaigns: [{ campaignId, subject, accounts }] }, or
 *    { total: null, topCampaigns: [] } when the count is unavailable, so the UI
 *    can show "no data" instead of a zero nobody measured. Never throws.
 *
 * One window query over users. The sparse `acquisition.campaignId` index serves
 * the per-campaign count on the campaign report; this one filters on
 * `acquisition.source` and a date, which is an admin-only read a few times a
 * day. Index `{ 'acquisition.source': 1, createdAt: -1 }` if that ever changes.
 */
async function accountStats(start) {
  try {
    const User = require('../../models/User');
    const NewsletterCampaign = require('../../models/NewsletterCampaign');
    const rows = await User.aggregate([
      { $match: { 'acquisition.source': 'newsletter', createdAt: { $gte: start } } },
      { $group: { _id: { $ifNull: ['$acquisition.campaignId', null] }, accounts: { $sum: 1 } } },
      { $sort: { accounts: -1, _id: 1 } },
    ]);
    const total = rows.reduce((sum, r) => sum + r.accounts, 0);
    // Rows with no campaign id (the tag reached the browser without an issue)
    // count in the total but name no issue, so they are not listed.
    const named = rows.filter((r) => r._id).slice(0, TOP_ACCOUNT_CAMPAIGNS);
    const campaigns = named.length
      ? await NewsletterCampaign.find({ _id: { $in: named.map((r) => r._id) } })
          .select('subject name')
          .lean()
      : [];
    const byId = new Map(campaigns.map((c) => [String(c._id), c]));
    return {
      total,
      topCampaigns: named.map((r) => {
        const c = byId.get(String(r._id));
        return {
          campaignId: String(r._id),
          subject: (c && (c.subject || c.name)) || '',
          accounts: r.accounts,
        };
      }),
    };
  } catch (err) {
    console.error('[newsletter growth] accounts count failed:', err && err.message);
    return { total: null, topCampaigns: [] };
  }
}

/**
 * -> { days, since, totals: { signups, confirmed, confirmRate, pending, unsubscribedSince },
 *      daily: [{ date, signups, confirmed }] (zero-filled, oldest first),
 *      byPlacement: [{ placement, signups, confirmed, confirmRate }] (most signups first),
 *      byPage: [{ path, signups, confirmed }] (top 15),
 *      accounts: { total, topCampaigns: [{ campaignId, subject, accounts }] } }
 */
async function signupStats({ days = DEFAULT_DAYS, now = new Date() } = {}) {
  const n = parseDays(days);
  const start = windowStart(n, now);
  const confirmedExpr = {
    $cond: [
      {
        $or: [
          { $ne: [{ $ifNull: ['$subscribedAt', null] }, null] },
          { $ne: [{ $ifNull: ['$confirmedAt', null] }, null] },
        ],
      },
      1,
      0,
    ],
  };
  const statusIs = (s) => ({ $cond: [{ $eq: ['$status', s] }, 1, 0] });

  const accountsPromise = accountStats(start);
  const [facet] = await NewsletterSubscriber.aggregate([
    { $match: { source: 'site', createdAt: { $gte: start } } },
    ...labelStages(),
    {
      // Every facet is bounded (1 + days + placements + TOP_PAGES rows), so the
      // single result document stays small however many labels exist.
      $facet: {
        totals: [
          {
            $group: {
              _id: null,
              signups: { $sum: 1 },
              confirmed: { $sum: confirmedExpr },
              pending: { $sum: statusIs('pending') },
              unsubscribedSince: { $sum: statusIs('unsubscribed') },
            },
          },
        ],
        daily: [
          {
            $group: {
              _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } },
              signups: { $sum: 1 },
              confirmed: { $sum: confirmedExpr },
            },
          },
        ],
        byPlacement: [{ $group: { _id: '$placement', signups: { $sum: 1 }, confirmed: { $sum: confirmedExpr } } }],
        byPage: [
          { $match: { path: { $ne: '' } } },
          { $group: { _id: '$path', signups: { $sum: 1 }, confirmed: { $sum: confirmedExpr } } },
          { $sort: { signups: -1, confirmed: -1, _id: 1 } },
          { $limit: TOP_PAGES },
        ],
      },
    },
  ]);

  const t = (facet && facet.totals && facet.totals[0]) || {};
  const totals = {
    signups: t.signups || 0,
    confirmed: t.confirmed || 0,
    confirmRate: rate(t.confirmed || 0, t.signups || 0),
    pending: t.pending || 0,
    unsubscribedSince: t.unsubscribedSince || 0,
  };

  const perDay = new Map(((facet && facet.daily) || []).map((r) => [r._id, r]));
  const daily = [];
  for (let i = 0; i < n; i++) {
    const date = new Date(start.getTime() + i * DAY_MS).toISOString().slice(0, 10);
    const r = perDay.get(date);
    daily.push({ date, signups: r ? r.signups : 0, confirmed: r ? r.confirmed : 0 });
  }

  const bySignups = (a, b) => b.signups - a.signups || b.confirmed - a.confirmed;
  const byPlacement = ((facet && facet.byPlacement) || [])
    .map((r) => ({ placement: r._id, signups: r.signups, confirmed: r.confirmed }))
    .sort((a, b) => bySignups(a, b) || a.placement.localeCompare(b.placement))
    .map((p) => ({ ...p, confirmRate: rate(p.confirmed, p.signups) }));
  // Already sorted and capped in Mongo.
  const byPage = ((facet && facet.byPage) || []).map((r) => ({ path: r._id, signups: r.signups, confirmed: r.confirmed }));

  return { days: n, since: start.toISOString(), totals, daily, byPlacement, byPage, accounts: await accountsPromise };
}

module.exports = {
  signupStats,
  accountStats,
  parseDays,
  parseSourceDetail,
  windowStart,
  ALLOWED_DAYS,
  TOP_PAGES,
  TOP_ACCOUNT_CAMPAIGNS,
  KNOWN_PLACEMENTS,
};
