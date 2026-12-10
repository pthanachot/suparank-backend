/**
 * Public newsletter endpoints (mounted at /api/public/newsletter in index.js;
 * the browser and mail clients reach them as /api/public-newsletter/... on the
 * app origin through the frontend rewrite).
 *
 * UNAUTHENTICATED by design. KEEP IN SYNC with services/newsletter/links.js,
 * which builds the URLs that point here.
 */
const express = require('express');
const router = express.Router();
const c = require('../controllers/newsletterPublicController');
const { buildNewsletterTrackingLimiter } = require('../middleware/apiRateLimit');

// Pixel + click: own per-IP limiter (they skip the global one). Over the limit
// they still answer, without recording (see buildNewsletterTrackingLimiter).
const trackingLimiter = buildNewsletterTrackingLimiter();

router.get('/info', c.info);
router.post('/subscribe', c.subscribe);
router.post('/confirm', c.confirm);
router.get('/unsubscribe/info', c.unsubscribeInfo);
// A GET on the List-Unsubscribe URL (a person pasting it, a client that does
// not do RFC 8058): 302 to our unsubscribe page. Never unsubscribes by itself.
router.get('/unsubscribe', c.unsubscribeRedirect);
// Our unsubscribe page (JSON) AND RFC 8058 one-click (form body
// "List-Unsubscribe=One-Click", token in the query string).
router.post('/unsubscribe', c.unsubscribe);
router.post('/resubscribe', c.resubscribe);
router.get('/o/:sendId/:sig.gif', trackingLimiter, c.openPixel);
router.get('/c/:sendId', trackingLimiter, c.click);
router.post('/webhooks/brevo/:key', c.brevoWebhook);

// ─── ARCHIVE feature (controllers/newsletterArchiveController.js) ──────────
// Web version of one send (/view/:sendId?s=), archive list, one issue by slug.
const archive = require('../controllers/newsletterArchiveController');
router.get('/view/:sendId', archive.viewSend);
router.get('/archive', archive.listArchive);
router.get('/issues/:slug', archive.getIssue);
// END ARCHIVE

// ─── GROWTH feature (signup source tracking etc., if it needs public routes) ─
// END GROWTH

module.exports = router;
