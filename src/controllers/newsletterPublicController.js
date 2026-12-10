/**
 * Newsletter, public side (mounted at /api/public/newsletter, reached from the
 * browser and from mail clients through the frontend rewrite
 * /api/public-newsletter). Unauthenticated by design.
 *
 * Posture (mirrors publicContactController):
 *   - signup: honeypot, strict validation, then a per-IP daily cap that FAILS
 *     OPEN (a DB hiccup must not take the signup form down), and one generic
 *     answer for every address (no enumeration);
 *   - unsubscribe works for our page (JSON) and for RFC 8058 one-click (mail
 *     clients POST `List-Unsubscribe=One-Click` with the token in the query);
 *   - the open pixel ALWAYS returns the gif; the click redirect only follows a
 *     signed http(s) target, anything else lands on the newsletter page (never
 *     an open redirect). A verified target on one of OUR hosts also carries the
 *     campaign tag out (services/newsletter/attribution.js);
 *   - the Brevo webhook is keyed by an HMAC path segment and always answers 200.
 */
const crypto = require('crypto');
const publicToolsService = require('../services/publicToolsService');
const settingsService = require('../services/newsletter/settingsService');
const subscriberService = require('../services/newsletter/subscriberService');
const tracking = require('../services/newsletter/tracking');
const links = require('../services/newsletter/links');
const attribution = require('../services/newsletter/attribution');
const { verify, webhookKey, isTokenShape } = require('../services/newsletter/tokens');
const { isHttpUrl } = require('../services/newsletter/render');

const RATE_LIMIT_ID = 'newsletter-subscribe';
const MAX_PER_DAY = 10;
const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

// 43-byte transparent 1x1 GIF.
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');

const str = (v) => (typeof v === 'string' ? v : '');

function noStore(res) {
  res.set('Cache-Control', 'no-store, private');
}

// ─── GET /info ───────────────────────────────────────────────

/**
 * The public promo config (GROWTH feature): the signup pop-up and the inline
 * block read it from /info. Only these known keys, with the model defaults
 * filled in, so nothing else in the settings document can leak.
 */
function publicPromo(s) {
  const p = (s && s.promo) || {};
  const int = (v, d) => (Number.isInteger(v) ? v : d);
  const line = (v, d) => (typeof v === 'string' ? v : d);
  return {
    popupEnabled: Boolean(p.popupEnabled),
    popupStyle: p.popupStyle === 'modal' ? 'modal' : 'slide',
    popupDelaySeconds: int(p.popupDelaySeconds, 20),
    popupScrollPercent: int(p.popupScrollPercent, 50),
    popupFrequencyDays: int(p.popupFrequencyDays, 14),
    popupPaths: Array.isArray(p.popupPaths) ? p.popupPaths.filter((x) => typeof x === 'string') : ['/'],
    popupTitle: line(p.popupTitle, 'Get practical SEO and AI search tips'),
    popupBody: line(p.popupBody, 'Join the SupaRank newsletter. Unsubscribe anytime.'),
    popupButton: line(p.popupButton, 'Subscribe'),
    inlineEnabled: p.inlineEnabled !== false,
  };
}

const info = async (req, res) => {
  try {
    const s = await settingsService.getSettings();
    res.set('Cache-Control', 'public, max-age=300');
    return res.json({
      name: s.name,
      description: s.description,
      doubleOptIn: Boolean(s.doubleOptIn),
      promo: publicPromo(s),
    });
  } catch (err) {
    console.error('[newsletter] info failed:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
};

// ─── POST /subscribe ─────────────────────────────────────────

const subscribe = async (req, res) => {
  noStore(res);
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    // 1. Honeypot: a generic answer, so a bot learns nothing.
    if (typeof body._hp === 'string' && body._hp.length > 0) {
      return res.status(400).json({ error: 'invalid request' });
    }
    const email = str(body.email).trim();
    if (!subscriberService.isValidEmail(email)) {
      return res.status(400).json({ error: 'Enter a valid email address' });
    }
    if (body.name != null && (typeof body.name !== 'string' || body.name.trim().length > 120)) {
      return res.status(400).json({ error: 'Name must be 120 characters or less' });
    }
    const source = str(body.source).trim().slice(0, 200);

    // 2. Per-IP cap after validation (malformed posts must not burn a real
    //    visitor's allowance on a shared address). FAIL OPEN on DB errors.
    let allowed = true;
    try {
      ({ allowed } = await publicToolsService.consumeRateLimit(req.ip, RATE_LIMIT_ID, MAX_PER_DAY));
    } catch (rateErr) {
      console.error('[newsletter] rate limit unavailable, allowing signup:', rateErr.message);
    }
    if (!allowed) {
      return res.status(429).json({ error: 'Too many signups from this network today. Try again tomorrow.' });
    }

    const result = await subscriberService.subscribe({
      email,
      name: str(body.name),
      source: 'site',
      sourceDetail: source,
      ip: req.ip || '',
      userAgent: str(req.get('user-agent')),
      consentText: `Subscribed via ${source || 'site form'}`,
    });
    return res.json({ ok: true, doubleOptIn: Boolean(result.doubleOptIn) });
  } catch (err) {
    if (err && err.status === 400) return res.status(400).json({ error: err.message });
    console.error('[newsletter] subscribe failed:', err && err.message);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
};

// ─── POST /confirm ───────────────────────────────────────────

const confirm = async (req, res) => {
  noStore(res);
  try {
    const token = req.body && req.body.token;
    if (typeof token !== 'string' || !token || token.length > 200) {
      return res.status(400).json({ error: 'invalid request' });
    }
    const [r, s] = await Promise.all([subscriberService.confirm(token), settingsService.getSettings()]);
    return res.json({ status: r.status, newsletterName: s.name });
  } catch (err) {
    console.error('[newsletter] confirm failed:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
};

// ─── GET /unsubscribe/info ───────────────────────────────────

const unsubscribeInfo = async (req, res) => {
  noStore(res);
  try {
    const sub = await subscriberService.getByUnsubToken(str(req.query.t));
    if (!sub) return res.status(404).json({ status: 'invalid' });
    const s = await settingsService.getSettings();
    return res.json({ status: sub.status, email: subscriberService.maskEmail(sub.email), newsletterName: s.name });
  } catch (err) {
    console.error('[newsletter] unsubscribe info failed:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
};

// ─── GET /unsubscribe?t=&s= (List-Unsubscribe URL opened) ────

/**
 * The List-Unsubscribe URL is POST-only by design (RFC 8058: a GET must never
 * unsubscribe, link scanners prefetch). A person who opens it gets our page,
 * which asks before doing anything. A malformed token still lands on the page,
 * which then says the link is not valid.
 */
const unsubscribeRedirect = (req, res) => {
  noStore(res);
  const t = str(req.query.t);
  const s = str(req.query.s);
  const token = isTokenShape(t) ? t : '';
  const sendId = token && OBJECT_ID_RE.test(s) ? s : null;
  return res.redirect(302, links.unsubscribePageUrl(token, sendId));
};

// ─── POST /unsubscribe (our page + RFC 8058 one-click) ───────

const unsubscribe = async (req, res) => {
  noStore(res);
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const token = str(body.token) || str(req.query.t);
    const sendId = str(body.sendId) || str(req.query.s);
    const reason = str(body.reason).slice(0, 500);
    const r = await subscriberService.unsubscribe(token, { reason, sendId: OBJECT_ID_RE.test(sendId) ? sendId : null });
    if (r.status === 'invalid') return res.status(404).json({ status: 'invalid' });
    return res.json({ status: 'unsubscribed' });
  } catch (err) {
    console.error('[newsletter] unsubscribe failed:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
};

// ─── POST /resubscribe ───────────────────────────────────────

const resubscribe = async (req, res) => {
  noStore(res);
  try {
    const token = str(req.body && req.body.token);
    const r = await subscriberService.resubscribe(token, { ip: req.ip || '', userAgent: str(req.get('user-agent')) });
    if (r.status === 'invalid') return res.status(404).json({ status: 'invalid' });
    if (r.status === 'conflict') {
      return res.status(409).json({ status: r.current || 'invalid', error: 'This address cannot be resubscribed from here.' });
    }
    return res.json({ status: 'subscribed' });
  } catch (err) {
    console.error('[newsletter] resubscribe failed:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
};

// ─── GET /o/:sendId/:sig.gif ─────────────────────────────────

const openPixel = async (req, res) => {
  const { sendId, sig } = req.params;
  let valid = false;
  try {
    valid = OBJECT_ID_RE.test(sendId) && verify(sig, 'o', sendId);
  } catch (err) {
    console.error('[newsletter] pixel verify failed:', err.message);
  }
  // Answer first, record after: a slow or unavailable database must never
  // delay the image (or the redirect below). recordOpen never rejects.
  // Over the per-IP tracking limit: the gif, but nothing recorded.
  if (valid && !req.newsletterTrackingLimited) tracking.recordOpen(sendId);
  res.set({
    'Content-Type': 'image/gif',
    'Content-Length': String(PIXEL.length),
    'Cache-Control': 'no-store, private',
    Pragma: 'no-cache',
    Expires: '0',
  });
  return res.status(200).end(PIXEL);
};

// ─── GET /c/:sendId?u=&s= ────────────────────────────────────

const click = async (req, res) => {
  noStore(res);
  const { sendId } = req.params;
  const u = str(req.query.u);
  const s = str(req.query.s);
  let target = null;
  try {
    if (OBJECT_ID_RE.test(sendId) && u && isHttpUrl(u) && verify(s, 'c', sendId, u)) target = u;
  } catch (err) {
    console.error('[newsletter] click verify failed:', err.message);
  }
  if (!target) return res.redirect(302, links.landingUrl());
  // never rejects; not awaited (see openPixel). Over the per-IP tracking
  // limit the reader still gets the link, the click is just not recorded.
  if (!req.newsletterTrackingLimited) tracking.recordClick(sendId, target);
  // ATTRIBUTION: the signature covers the ORIGINAL url, so it is verified
  // above and only then decorated. A target on one of our own hosts gets the
  // campaign tag (utm_* + nl_c) so a later signup can say which issue brought
  // it; any other host redirects byte identical, exactly as before. Both the
  // campaign lookup and the rewrite swallow their own errors, so the reader
  // always gets the link.
  if (attribution.isOwnUrl(target)) {
    target = attribution.decorateTarget(target, await attribution.campaignIdForSend(sendId));
  }
  return res.redirect(302, target);
};

// ─── POST /webhooks/brevo/:key ───────────────────────────────

function keyMatches(given) {
  let expected;
  try {
    expected = webhookKey();
  } catch (err) {
    console.error('[newsletter] webhook key unavailable:', err.message);
    return false;
  }
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const brevoWebhook = async (req, res) => {
  if (!keyMatches(req.params.key)) return res.status(404).json({ error: 'Not found' });
  try {
    await tracking.handleBrevoEvents(req.body);
  } catch (err) {
    console.error('[newsletter] brevo webhook failed:', err.message);
  }
  return res.json({ ok: true });
};

module.exports = {
  info,
  subscribe,
  confirm,
  unsubscribeInfo,
  unsubscribeRedirect,
  unsubscribe,
  resubscribe,
  openPixel,
  click,
  brevoWebhook,
  PIXEL,
};
