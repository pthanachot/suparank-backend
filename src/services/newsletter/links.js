/**
 * Every absolute URL the newsletter puts in an email or shows to an admin.
 *
 * By default all of them live on the APP origin (appUrl(), the Next.js
 * frontend), never on the backend host: the frontend rewrites
 * `/api/public-newsletter/:path*` to this backend's
 * `/api/public/newsletter/:path*` (suparank/next.config.ts), and serves the
 * human pages `/newsletter/confirm` and `/newsletter/unsubscribe`. Mail
 * clients and Brevo therefore only ever see one domain.
 *
 * OWN SENDING DOMAIN (phase 3). `NEWSLETTER_URL` moves every reader-facing URL
 * to the newsletter's own host (newsletter.suparank.ai), so a spam complaint
 * on an issue lands on that domain's reputation and not on the one that
 * carries password resets and verification codes. On that host the pages
 * answer on SHORT paths (`/confirm`, `/unsubscribe`, `/archive`,
 * `/issues/<slug>`, `/view/<id>`, and `/` for the landing page), because the
 * frontend middleware rewrites them to the `/newsletter...` pages. The API
 * path stays `/api/public-newsletter/...` on either host: one Next app serves
 * both, so the rewrite to this backend works from both.
 *
 * `NEWSLETTER_URL` IS UNSET IN PRODUCTION TODAY, and while it is unset every
 * URL here is byte-identical to phase 2. tests/newsletter/sendingDomain.test.js
 * pins that against a frozen table.
 *
 * KEEP IN SYNC with routes/publicNewsletterRoutes.js, the frontend pages and
 * the newsletter-host routing table in suparank/lib/newsletterHost.ts, which
 * is where the frontend maps those short paths back to the /newsletter pages.
 */
const { appUrl } = require('../../config/appUrl');
const { sign, webhookKey } = require('./tokens');

/** A bare origin: scheme + host (+ port). No path, query or fragment. */
const ORIGIN_RE = /^https?:\/\/[^/?#\s]+$/i;

let warnedBadNewsletterUrl = false;

/**
 * The origin every reader-facing newsletter URL is built on.
 *
 * `NEWSLETTER_URL` when it names a bare http(s) origin (trailing slashes are
 * trimmed), else `appUrl()`. A malformed value falls back instead of going
 * out: a broken origin would break every link in every issue, and the
 * unsubscribe link is a legal requirement. Logged once, because this is called
 * per recipient on a send.
 *
 * Resolved on every call, never cached at require time: the tests set and
 * delete the var between cases, same contract as config/appUrl.js.
 */
function newsletterOrigin() {
  const raw = String(process.env.NEWSLETTER_URL || '')
    .trim()
    .replace(/\/+$/, '');
  if (!raw) return appUrl();
  if (ORIGIN_RE.test(raw)) return raw;
  if (!warnedBadNewsletterUrl) {
    warnedBadNewsletterUrl = true;
    console.warn(
      `[newsletter] NEWSLETTER_URL is not an origin like https://newsletter.suparank.ai (got "${raw}"); ` +
        `newsletter links stay on ${appUrl()}.`
    );
  }
  return appUrl();
}

/** Host of an origin, lowercased; '' when it cannot be parsed. */
function hostOf(origin) {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * True when emailed links point at a host of their own.
 *
 * Also the switch between the short paths and the `/newsletter...` ones: the
 * short paths only exist where the middleware rewrites them, so a
 * `NEWSLETTER_URL` that names the main site keeps the long paths and behaves
 * exactly like an unset one.
 */
function linksOnOwnDomain() {
  const own = hostOf(newsletterOrigin());
  return Boolean(own) && own !== hostOf(appUrl());
}

/** True when `NEWSLETTER_URL` holds a usable origin (whatever host it names). */
function newsletterUrlConfigured() {
  const raw = String(process.env.NEWSLETTER_URL || '')
    .trim()
    .replace(/\/+$/, '');
  return Boolean(raw) && ORIGIN_RE.test(raw);
}

/**
 * One reader-facing page URL. `shortPath` is the path on the newsletter host
 * ('/' for the landing page); on the main site the same page lives under
 * `/newsletter`.
 */
function pageUrl(shortPath) {
  const origin = newsletterOrigin();
  if (linksOnOwnDomain()) return `${origin}${shortPath}`;
  return shortPath === '/' ? `${origin}/newsletter` : `${origin}/newsletter${shortPath}`;
}

const API = () => `${newsletterOrigin()}/api/public-newsletter`;

/** Human confirmation page (double opt-in). */
function confirmUrl(confirmToken) {
  return `${pageUrl('/confirm')}?t=${encodeURIComponent(confirmToken)}`;
}

/** Human unsubscribe page (footer link). `sendId` attributes the unsubscribe to a campaign. */
function unsubscribePageUrl(unsubToken, sendId = null) {
  const s = sendId ? `&s=${encodeURIComponent(String(sendId))}` : '';
  return `${pageUrl('/unsubscribe')}?t=${encodeURIComponent(unsubToken)}${s}`;
}

/** RFC 8058 one-click target for the List-Unsubscribe header (POST, no page). */
function oneClickUnsubscribeUrl(unsubToken, sendId = null) {
  const s = sendId ? `&s=${encodeURIComponent(String(sendId))}` : '';
  return `${API()}/unsubscribe?t=${encodeURIComponent(unsubToken)}${s}`;
}

/** The List-Unsubscribe header pair for one recipient. */
function listUnsubscribeHeaders(unsubToken, sendId = null) {
  return {
    'List-Unsubscribe': `<${oneClickUnsubscribeUrl(unsubToken, sendId)}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

/** 1x1 open-tracking gif for one send. */
function openPixelUrl(sendId) {
  const id = String(sendId);
  return `${API()}/o/${id}/${sign('o', id)}.gif`;
}

/** Signed click redirect for one send + target URL. */
function clickUrl(sendId, url) {
  const id = String(sendId);
  return `${API()}/c/${id}?u=${encodeURIComponent(url)}&s=${sign('c', id, url)}`;
}

/**
 * The URL to paste into Brevo > Transactional > Settings > Webhook.
 *
 * DELIBERATELY on appUrl(), even once NEWSLETTER_URL is set. No reader ever
 * sees it: the owner pastes it into Brevo once. Both hosts serve
 * `/api/public-newsletter/*` through the same Next app, so moving it would buy
 * nothing and cost something real: an owner who had already configured the
 * webhook would find a different URL here than the one in Brevo, with no way
 * to tell whether to re-paste it. The old one would keep working, which makes
 * a silent mismatch, not a safe one. So the webhook URL never changes.
 */
function brevoWebhookUrl() {
  return `${appUrl()}/api/public-newsletter/webhooks/brevo/${webhookKey()}`;
}

/**
 * "View in browser" for one send (archive feature). Signed per send, so the
 * web version can show that recipient's email without exposing other sends.
 * Served by the frontend page /newsletter/view/<sendId>?s=<sig> (/view/<id> on
 * the newsletter host).
 */
function webVersionUrl(sendId) {
  const id = String(sendId);
  return `${pageUrl(`/view/${id}`)}?s=${sign('v', id)}`;
}

/** Public archive index and one archived issue. */
function archiveUrl() {
  return pageUrl('/archive');
}
function issueUrl(slug) {
  return pageUrl(`/issues/${encodeURIComponent(slug)}`);
}

/** Public landing page with the signup form (the home page of the newsletter host). */
function landingUrl() {
  return pageUrl('/');
}

module.exports = {
  confirmUrl,
  unsubscribePageUrl,
  oneClickUnsubscribeUrl,
  listUnsubscribeHeaders,
  openPixelUrl,
  clickUrl,
  brevoWebhookUrl,
  landingUrl,
  webVersionUrl,
  archiveUrl,
  issueUrl,
  // Sending domain (phase 3): where reader-facing links point, for the admin
  // setup panel and for callers that must know whether the move has happened.
  newsletterOrigin,
  linksOnOwnDomain,
  newsletterUrlConfigured,
};
