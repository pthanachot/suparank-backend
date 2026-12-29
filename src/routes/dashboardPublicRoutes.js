/**
 * The client link of a dashboard. Mounted at /api/public/dashboards. The Next
 * route handlers under the same path forward the visitor's address and the
 * password header.
 *
 * UNAUTHENTICATED on purpose: the address is a random token of 64 characters.
 * Only GET, and only the published state. A request names a page of the
 * dashboard and dates, never a number, a site or a source.
 */
const express = require('express');
const router = express.Router();
const flagService = require('../services/flagService');
const { buildDashboardLimiters } = require('../middleware/apiRateLimit');

// Loaded on first use, and a rejected handler reaches the error handler.
const h = (name) => (req, res, next) =>
  Promise.resolve().then(() => require('../controllers/clientDashboardController')[name](req, res, next)).catch(next);

// The address is a secret and the numbers are live: nothing here is stored by
// a browser, a proxy or a search engine.
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});

// The launch switch. A neutral 404 when it is off, 503 when it cannot be read,
// so a page that works is never called missing.
router.use(async (req, res, next) => {
  try {
    if (await flagService.isFlagLive('clientDashboards', { strict: true })) return next();
    return res.status(404).json({ error: 'This page is not available.', code: 'link_not_found' });
  } catch {
    res.set('Retry-After', '10');
    return res.status(503).json({ error: 'Please try again in a moment.', code: 'TRY_AGAIN' });
  }
});

const limiters = buildDashboardLimiters();
router.get('/:token', ...limiters, h('publicGet'));
router.get('/:token/meta', ...limiters, h('publicMeta'));
router.get('/:token/data', ...limiters, h('publicData'));

module.exports = router;
