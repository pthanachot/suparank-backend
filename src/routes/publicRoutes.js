/**
 * Public, unauthenticated endpoints (mounted at /api/public in index.js).
 * Everything here is token-gated (unguessable 64-hex tokens) and returns
 * display-safe payloads only — no auth middleware on purpose.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const reportController = require('../controllers/reportController');
const reportDeliveryController = require('../controllers/reportDeliveryController');
const reportAssetController = require('../controllers/reportAssetController');
const siteIconController = require('../controllers/siteIconController');
const { makeHandler, buildReportAssetLimiter, buildSiteIconLimiter } = require('../middleware/apiRateLimit');

// Shared monthly report (Phase 14) — token minted via the share endpoint
router.get('/reports/:token', reportController.publicReport);
// Link-preview metadata (title + display brand). Never records an open, so
// the page head and chat-app preview bots can call it freely.
router.get('/reports/:token/meta', reportController.publicReportMeta);
// crq: the client downloads the PDF of what the link shows. Expensive (a
// headless render), so a tight per-IP limit on top of the renderer's own
// concurrency cap.
const PUBLIC_PDF_WINDOW_MS = 10 * 60 * 1000;
const publicPdfLimiter = rateLimit({
  windowMs: PUBLIC_PDF_WINDOW_MS,
  max: 10,
  keyGenerator: (req) => `rpdf:${req.ip || req.socket?.remoteAddress || 'unknown'}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: makeHandler(PUBLIC_PDF_WINDOW_MS, 'report-public-pdf'),
});
router.get('/reports/:token/pdf', publicPdfLimiter, reportController.publicReportPdf);

// Client Reports v3: a report image (page art, image blocks) by its public
// id (192 random bits). Loaded by <img> with no session on client links,
// PDFs and the editor, several per page, so it skips the global limiter and
// has its own large per-IP flood guard (like /api/b2-image). Cached a year.
router.get('/report-assets/:assetId', buildReportAssetLimiter(), reportAssetController.publicAsset);

// The logo of a public website that a report or a dashboard names. The address
// is the key of a stored icon, never a website or a URL (services/siteIcons).
router.get('/site-icons/:key', buildSiteIconLimiter(), siteIconController.publicIcon);

// Monthly report email unsubscribe (Report Builder v2). The token is a
// signed { workspace, email } pair (reportEmailService). GET shows the page,
// POST unsubscribes (also the RFC 8058 one-click POST a mail client sends).
// Per-IP flood guard: sized so a mail provider's one-click requests from a
// shared address never reach it.
const UNSUBSCRIBE_WINDOW_MS = 60 * 1000;
const unsubscribeLimiter = rateLimit({
  windowMs: UNSUBSCRIBE_WINDOW_MS,
  max: 60,
  keyGenerator: (req) => `unsub:${req.ip || req.socket?.remoteAddress || 'unknown'}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: makeHandler(UNSUBSCRIBE_WINDOW_MS, 'report-unsubscribe'),
});
router.get('/report-email/unsubscribe/:token', unsubscribeLimiter, reportDeliveryController.publicUnsubscribeInfo);
router.post('/report-email/unsubscribe/:token', unsubscribeLimiter, reportDeliveryController.publicUnsubscribe);

module.exports = router;
