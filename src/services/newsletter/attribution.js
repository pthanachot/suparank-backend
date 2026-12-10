/**
 * Click to signup attribution: "which issue brought me new SupaRank accounts?"
 *
 * IDENTITIES STAY SEPARATE. A newsletter subscriber is not a user and a user is
 * not a subscriber. Nothing here reads a subscriber by email, writes an email
 * onto a user, or joins the two collections. The only thing that travels from
 * the email to the account is a CAMPAIGN ID, carried by the link and by a
 * first-party cookie in the reader's browser:
 *
 *   1. the signed click redirect appends `nl_c=<campaignId>` (plus the three
 *      usual utm_* params) when the target is one of our own hosts;
 *   2. the browser remembers that as a first touch (lib/attribution.ts, only
 *      with analytics consent);
 *   3. a signup posts it back, and it is stored on `User.acquisition`.
 *
 * Because step 2 needs consent, the resulting counts are a FLOOR, never a
 * total. The admin UI says so.
 *
 * `User.onboarding.referralSources` is the separate self-reported answer to
 * "how did you hear about us" and is not touched by any of this.
 */
const NewsletterSend = require('../../models/NewsletterSend');
const { appUrl } = require('../../config/appUrl');

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const PATH_MAX = 200;
/** The only source this module ever mints or accepts. */
const SOURCE = 'newsletter';
const CAMPAIGN_PARAM = 'nl_c';
/** Hard ceiling on the one extra read the click redirect does (see below). */
const LOOKUP_TIMEOUT_MS = 500;

const str = (v) => (typeof v === 'string' ? v : '');

/**
 * The hosts we are allowed to decorate. A click to someone else's site must
 * leave their URL byte identical: utm params we add there would be our
 * campaign leaking into a third party's analytics, and the signature only ever
 * covered the original URL.
 *
 * The site is APP_URL (via appUrl()) and FRONTEND_URL, the legacy name
 * appUrl() falls back to; both are listed because either may name the site
 * while the other names nothing. Each host also counts with and without
 * `www.`, because authors paste either form and both reach the same site.
 * Read per call, not at require time, so the env is always current.
 */
function ourHostnames() {
  const out = new Set();
  for (const raw of [appUrl(), process.env.FRONTEND_URL]) {
    const v = str(raw).trim();
    if (!v) continue;
    try {
      const host = new URL(v).hostname.toLowerCase();
      out.add(host);
      out.add(host.startsWith('www.') ? host.slice(4) : `www.${host}`);
    } catch {
      // A misconfigured env var must not make every click redirect fail.
    }
  }
  return out;
}

/** True when `url` points at a host of ours over http(s). Never throws. */
function isOwnUrl(url) {
  try {
    const u = new URL(str(url));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return ourHostnames().has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Add the campaign tag to a click target, or return the URL untouched.
 *
 * - foreign hosts: returned EXACTLY as given (same string, not re-serialized);
 * - a param the author already wrote always wins, we never overwrite one;
 * - without a campaign id we still say the visit came from the newsletter by
 *   email, which is true and feeds the growth total, but we claim no issue.
 *
 * Never throws: a bad URL comes back unchanged.
 */
function decorateTarget(url, campaignId) {
  const original = str(url);
  if (!isOwnUrl(original)) return original;
  try {
    const u = new URL(original);
    const id = OBJECT_ID_RE.test(str(campaignId)) ? String(campaignId) : '';
    const add = { utm_source: SOURCE, utm_medium: 'email' };
    if (id) {
      add.utm_campaign = id;
      add[CAMPAIGN_PARAM] = id;
    }
    for (const [k, v] of Object.entries(add)) {
      if (!u.searchParams.has(k)) u.searchParams.set(k, v);
    }
    return u.toString();
  } catch {
    return original;
  }
}

/**
 * The campaign a send belongs to, for the click redirect. ONE indexed read by
 * _id, capped with maxTimeMS and swallowing every error: the reader gets their
 * link either way, just without the tag. Never throws.
 */
async function campaignIdForSend(sendId) {
  try {
    if (!OBJECT_ID_RE.test(str(sendId))) return null;
    const row = await NewsletterSend.findById(sendId)
      .select('campaignId')
      .lean()
      .maxTimeMS(LOOKUP_TIMEOUT_MS);
    return row && row.campaignId ? String(row.campaignId) : null;
  } catch (err) {
    console.error('[newsletter] click campaign lookup failed:', err && err.message);
    return null;
  }
}

/** "/pricing?x=1#f" -> "/pricing". Anything that is not a path -> ''. */
function cleanPath(p) {
  const v = str(p).trim();
  if (!v.startsWith('/')) return '';
  return v.split(/[?#]/)[0].slice(0, PATH_MAX);
}

/**
 * A client-reported attribution value -> what we are willing to store, or null.
 *
 * Deliberately total and silent: every bad shape, wrong source, oversized
 * string or junk date becomes null or a dropped field. Signing up must never
 * fail, slow down or 400 because of an analytics value, so this function has
 * no error path at all.
 *
 * -> { source: 'newsletter', campaignId?, landingPath?, at? } | null
 */
function acquisitionFrom(raw) {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    // Only the source we mint ourselves. An unknown source is not "other", it
    // is not attribution at all.
    if (str(raw.source).trim().toLowerCase() !== SOURCE) return null;
    const out = { source: SOURCE };
    if (OBJECT_ID_RE.test(str(raw.campaignId))) out.campaignId = String(raw.campaignId);
    const path = cleanPath(raw.landingPath);
    if (path) out.landingPath = path;
    const at = new Date(str(raw.at));
    // Not a date, or a clock far enough off to be meaningless: leave it out.
    if (Number.isFinite(at.getTime()) && at.getTime() > 0 && at.getTime() < Date.now() + 86400000) {
      out.at = at;
    }
    return out;
  } catch {
    return null;
  }
}

module.exports = {
  SOURCE,
  CAMPAIGN_PARAM,
  LOOKUP_TIMEOUT_MS,
  ourHostnames,
  isOwnUrl,
  decorateTarget,
  campaignIdForSend,
  acquisitionFrom,
};
