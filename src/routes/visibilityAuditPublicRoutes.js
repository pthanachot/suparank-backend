/**
 * AI Audits, the prospect's side (aud/SPEC.md section 4). Mounted at
 * /api/public/visibility-audits; the Next route handlers under the same path
 * forward the visitor's address and the tenant headers.
 *
 * UNAUTHENTICATED on purpose. A page is opened by its public slug, everything
 * else by a random 64-hex token (stop links by a signed one). index.js parses
 * the bodies at 16 KB, before the global parser. Spend protection (proof of
 * work, honeypot, daily caps, budget) is in the start handler, SPEC D7.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const flagService = require('../services/flagService');
const { makeHandler, buildAuditStatusLimiter } = require('../middleware/apiRateLimit');

// Loaded on first use, and a rejected handler reaches the error handler.
const h = (name) => (req, res, next) =>
  Promise.resolve().then(() => require('../controllers/visibilityAuditPublicController')[name](req, res, next)).catch(next);

const perIp = (bucket, windowMs, max) => rateLimit({
  windowMs,
  max,
  keyGenerator: (req) => `${bucket}:${req.ip || req.socket?.remoteAddress || 'unknown'}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: makeHandler(windowMs, bucket),
});

// Links are secrets and answers change while an audit runs: nothing on this
// path is stored by a browser, a proxy or a search engine.
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});

// Stopping the emails always works, also with the feature switched off. It
// skips the global limiter: a mail provider sends the one-click requests of
// many people from one address.
const stopLimiter = perIp('audit-stop', 60 * 1000, 120);
router.get('/stop/:token', stopLimiter, h('getStop'));
router.post('/stop/:token', stopLimiter, h('postStop'));

// The launch flag. A neutral 404 when it is off (no product name, SPEC D16);
// 503 when it cannot be read, so a page that works is never called missing.
router.use(async (req, res, next) => {
  try {
    if (await flagService.isFlagLive('visibilityAudit', { strict: true })) return next();
    return res.status(404).json({ error: 'This page is not available.', code: 'PAGE_NOT_FOUND' });
  } catch {
    res.set('Retry-After', '10');
    return res.status(503).json({ error: 'Please try again in a moment.', code: 'TRY_AGAIN', retryAfter: 10 });
  }
});

// ── The agency's page and its form ──
router.get('/pages/:slug', h('getPage'));
router.post('/pages/:slug/challenge', h('createChallenge'));
router.post('/pages/:slug/track', h('trackPage'));
router.post('/pages/:slug/start', h('startAudit'));

// ── Progress. Polled every few seconds, so it has its own limiter ──
router.get('/runs/:token', buildAuditStatusLimiter(), h('getRun'));
router.post('/runs/:token/value', h('saveRunValue'));

// ── The report ──
router.get('/reports/:token', h('getReport'));
router.get('/reports/:token/meta', h('getReportMeta'));
router.get('/reports/:token/answers', h('getReportAnswers'));
// A PDF starts a headless browser: few per address, like the shared reports.
router.get('/reports/:token/pdf', perIp('audit-public-pdf', 10 * 60 * 1000, 10), h('getReportPdf'));
router.post('/reports/:token/event', h('reportEvent'));
router.post('/reports/:token/remove', h('removeReport'));

module.exports = router;
