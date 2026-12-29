'use strict';

/**
 * POST /api/track (controllers/trackController). Called by our own website
 * route, never by a browser directly.
 */
const express = require('express');
const { track } = require('../controllers/trackController');
const { buildTrackLimiter } = require('../middleware/apiRateLimit');

const router = express.Router();

/**
 * Mounted in index.js where the bodies are read, before the app's own parsers:
 * the limit per visitor first, then a body of at most 16 KB. A body that
 * cannot be read gets the same empty answer as every other.
 */
router.readBody = [
  buildTrackLimiter(),
  express.json({ limit: '16kb', type: ['application/json', 'text/plain'] }),
  (err, req, res, _next) => res.status(204).end(),
];

router.post('/', track);

module.exports = router;
