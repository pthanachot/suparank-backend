const express = require('express');
const imageStorage = require('../services/imageStorage');
const { sanitizeSvgBuffer } = require('../utils/sanitizeSvg');

const router = express.Router();

// An SVG is served as bytes from here (so these headers reach the browser)
// instead of a redirect to storage. `sandbox` with no allow tokens gives a
// directly opened SVG an opaque origin with scripting off; default-src 'none'
// stops it loading anything. Neither affects an <img>, which is how the
// editor and exported articles show it.
const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/avif', 'application/octet-stream', 'binary/octet-stream']);

function notFound(res) {
  return res.status(404).json({ error: 'Image not found' });
}

/** Headers every response from this router carries. */
function setSafeHeaders(res) {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', SVG_CSP);
}

/**
 * GET /api/b2-image/* : serve a private B2 image.
 * No auth (an <img> sends none). Only image keys are served: the bucket also
 * holds private documents, and this route used to sign any key it was given.
 * Raster images redirect to a presigned URL that expires after 1 hour. SVG is
 * sanitized again and sent from here with a sandbox policy, which also covers
 * files stored before uploads were sanitized.
 */
async function serveImage(req, res) {
  const key = req.params[0];
  setSafeHeaders(res);
  if (!key) {
    return res.status(400).json({ error: 'Image key is required' });
  }
  if (!imageStorage.isServableImageKey(key)) {
    return res.status(404).json({ error: 'Image not found' });
  }

  if (!imageStorage.isEnabled()) {
    return res.status(503).json({ error: 'Image storage not configured' });
  }

  try {
    // SVG by key, or by what storage says the object is: a document stored
    // under a raster-looking key (or with any non-raster type) must not be
    // handed to the browser through a redirect. The type lookup is cached; if
    // it fails for a reason other than "no such object" the raster redirect
    // still happens, so a storage hiccup does not take images down.
    let asDocument = /\.svgz?$/i.test(key);
    if (!asDocument) {
      try {
        const type = await imageStorage.getStoredContentType(key);
        asDocument = !!type && !RASTER_TYPES.has(type.split(';')[0].trim());
      } catch (err) {
        if (imageStorage.isNotFoundError(err)) return notFound(res);
      }
    }
    if (asDocument) {
      const clean = sanitizeSvgBuffer(await imageStorage.getObjectBuffer(key));
      if (!clean) return notFound(res);
      res.set('Content-Type', 'image/svg+xml; charset=utf-8');
      res.set('Content-Disposition', 'inline');
      res.set('Cache-Control', 'public, max-age=3600');
      return res.status(200).send(clean);
    }
    const url = await imageStorage.getPresignedUrl(key);
    // Shorter than the signed URL's remaining life (at least two minutes).
    res.set('Cache-Control', 'private, max-age=60');
    res.redirect(302, url);
  } catch (err) {
    if (imageStorage.isNotFoundError(err)) return notFound(res);
    console.error('B2 image redirect error:', err.message);
    res.status(500).json({ error: 'Failed to serve image' });
  }
}

// Read-only: GET (Express answers HEAD from it). Everything else is refused
// here instead of falling through to later routers.
router.get('/*', serveImage);
router.all('/*', (req, res) => {
  setSafeHeaders(res);
  res.set('Allow', 'GET, HEAD');
  res.status(405).json({ error: 'Method not allowed' });
});

module.exports = router;
module.exports.serveImage = serveImage;
module.exports.SVG_CSP = SVG_CSP;
