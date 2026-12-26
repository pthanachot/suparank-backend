/**
 * Public free-tool endpoints (mounted at /api/public/tools in index.js).
 * UNAUTHENTICATED by design. Every route must:
 *   - cost nothing but our own server time: no AI model, no search results
 *     provider, no analysis engine, not even behind a switch. A million runs
 *     must not cost a cent of vendor money. tests/publicToolsNoPaidCalls.test.js
 *     walks everything this file loads and fails when that stops being true;
 *   - go through publicFetchGuard (switch, honeypot, strict validation, calls
 *     at once per visitor, daily units per visitor and for everybody);
 *   - never read or return tenant data.
 */
const express = require('express');
const router = express.Router();
const publicToolsService = require('../services/publicToolsService');
const publicFetchGuard = require('../middleware/publicFetchGuard');
const publicFetchController = require('../controllers/publicFetchController');
const { buildPublicFetchLimiter } = require('../middleware/apiRateLimit');

const { PAUSED_BODY } = publicFetchGuard;

/**
 * Mounted in index.js where the bodies are read, so before the app's own
 * parsers:
 *   1. the per-minute limit, so a flood of broken bodies is slowed down too;
 *   2. JSON only. A form or plain text can be posted by any other website
 *      through its visitors' browsers without asking us first (no preflight);
 *   3. a small body: the biggest honest one is a list of 25 addresses.
 */
const fetchLimiter = buildPublicFetchLimiter();
router.readBody = [
  (req, res, next) => (['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? next() : fetchLimiter(req, res, next)),
  (req, res, next) => {
    if (req.is('application/json') !== false) return next(); // null: there is no body
    return res.status(415).json({ error: 'send the request as JSON', code: 'JSON_ONLY' });
  },
  express.json({ limit: '128kb' }),
];

// MASTER KILL SWITCH (pricing launch S3: default ON). Everything under
// /api/public/tools 404s when PUBLIC_TOOLS_ENABLED=off|false|0 (read
// per-request so ops can flip it without a code change; the frontend twin is
// NEXT_PUBLIC_TOOLS_ENABLED, components/tools/registry.ts).
router.use((req, res, next) => {
  if (publicToolsService.toolsEnabled()) return next();
  return res.status(404).json({ ...PAUSED_BODY });
});

/**
 * GET /api/public/tools/status
 * Are the page checks open? No numbers and no config detail.
 *   fetch: { available, paused }
 *     paused     switched off (PUBLIC_TOOL_FETCH)
 *     available  not paused, and today's room for everybody is not used up
 *   tools: {}    kept for a frontend build from before 2026-12-26, which
 *                looked up its paid tools here. There are none any more.
 */
router.get('/status', async (req, res, next) => {
  try {
    const paused = !publicToolsService.fetchAvailable();
    const fetch = { available: !paused && !(await publicToolsService.fetchCapReached()), paused };
    res.json({ ok: true, fetch, tools: {} });
  } catch (err) {
    next(err);
  }
});

/* ── Page checks: our own fetcher (services/publicFetch) ───────────────── */

router.post('/pages', publicFetchGuard({ read: publicFetchController.readPagesBody }), publicFetchController.pages);
router.post('/status', publicFetchGuard({ read: publicFetchController.readStatusBody }), publicFetchController.status);
router.post('/site', publicFetchGuard({ read: publicFetchController.readSiteBody }), publicFetchController.site);
router.post('/sitemap', publicFetchGuard({ read: publicFetchController.readSitemapBody }), publicFetchController.sitemap);

module.exports = router;
