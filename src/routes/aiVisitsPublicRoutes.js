/**
 * AI Visits public ingest (mounted at /api/public/ai-visits in index.js; the
 * trackers and the visitor tag reach it as /api/public-ai-visits/... on the
 * app origin through the frontend rewrite). See aiv/SPEC.md section 5.
 *
 * UNAUTHENTICATED by design: /collect takes a server key (Bearer), /b a
 * public key plus the page host. index.js parses both bodies as text (64 KB)
 * before the global JSON parser; the global /api limiter skips this prefix
 * and controllers/aiVisitsIngestController.js limits per key instead.
 */
const express = require('express');
const router = express.Router();
const c = require('../controllers/aiVisitsIngestController');

router.post('/collect', c.collect);
router.post('/b', c.beacon);
router.get('/t.js', c.tagScript);
router.get('/patterns', c.patterns);

module.exports = router;
