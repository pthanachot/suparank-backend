/**
 * GET /api/public/site-icons/:key (no auth): one stored icon of a public
 * website, for <img> on report and dashboard pages, client links and PDFs. The
 * address takes a key only, never a website name or a URL, so nobody can make
 * us fetch anything with it (services/siteIcons).
 */
const siteIcons = require('../services/siteIcons');

function notFound(res, status = 404) {
  // Short: the icon may be stored a moment later.
  res.setHeader('Cache-Control', status === 404 ? 'public, max-age=300' : 'no-store');
  return res.status(status).json({ error: 'Icon not found', code: 'not_found' });
}

async function publicIcon(req, res) {
  try {
    const icon = await siteIcons.readIcon(req.params.key);
    if (!icon) return notFound(res);
    res.setHeader('Content-Type', icon.mime);
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Content-Disposition', 'inline');
    return res.status(200).send(icon.bytes);
  } catch (err) {
    console.error('Public site icon error:', err && err.message);
    return notFound(res, 500);
  }
}

module.exports = { publicIcon };
