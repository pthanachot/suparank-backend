/**
 * Every absolute URL the newsletter puts in an email or shows to an admin.
 *
 * All of them live on the APP origin (appUrl(), the Next.js frontend), never
 * on the backend host: the frontend rewrites `/api/public-newsletter/:path*`
 * to this backend's `/api/public/newsletter/:path*` (suparank/next.config.ts),
 * and serves the human pages `/newsletter/confirm` and `/newsletter/unsubscribe`.
 * Mail clients and Brevo therefore only ever see one domain.
 *
 * KEEP IN SYNC with routes/publicNewsletterRoutes.js and the frontend pages.
 */
const { appUrl } = require('../../config/appUrl');
const { sign, webhookKey } = require('./tokens');

const API = () => `${appUrl()}/api/public-newsletter`;

/** Human confirmation page (double opt-in). */
function confirmUrl(confirmToken) {
  return `${appUrl()}/newsletter/confirm?t=${encodeURIComponent(confirmToken)}`;
}

/** Human unsubscribe page (footer link). `sendId` attributes the unsubscribe to a campaign. */
function unsubscribePageUrl(unsubToken, sendId = null) {
  const s = sendId ? `&s=${encodeURIComponent(String(sendId))}` : '';
  return `${appUrl()}/newsletter/unsubscribe?t=${encodeURIComponent(unsubToken)}${s}`;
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

/** The URL to paste into Brevo > Transactional > Settings > Webhook. */
function brevoWebhookUrl() {
  return `${API()}/webhooks/brevo/${webhookKey()}`;
}

/**
 * "View in browser" for one send (archive feature). Signed per send, so the
 * web version can show that recipient's email without exposing other sends.
 * Served by the frontend page /newsletter/view/<sendId>?s=<sig>.
 */
function webVersionUrl(sendId) {
  const id = String(sendId);
  return `${appUrl()}/newsletter/view/${id}?s=${sign('v', id)}`;
}

/** Public archive index and one archived issue. */
function archiveUrl() {
  return `${appUrl()}/newsletter/archive`;
}
function issueUrl(slug) {
  return `${appUrl()}/newsletter/issues/${encodeURIComponent(slug)}`;
}

/** Public landing page with the signup form. */
function landingUrl() {
  return `${appUrl()}/newsletter`;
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
};
