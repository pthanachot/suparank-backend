/**
 * W0 request-timing log: one `[timing]` line for every request slower than
 * `minMs` (index.js mounts it with REQUEST_TIMING_MIN_MS, default 250 ms).
 *
 * crq wave 2: the line carries the PATH only, with every segment of 20+
 * characters masked as ":id" (apiRateLimit.safeRoute). Public report links
 * put the raw share token in the path (/api/public/reports/<token>/pdf, and
 * every public PDF render is slower than 250 ms), so the old line wrote live
 * link tokens into the logs. Ids, invite and reset tokens are masked too.
 * Never the query string: it can carry a token.
 */
const { safeRoute } = require('./apiRateLimit');

function timingLine(req, statusCode, ms) {
  const db = req._srTiming ? ` db=${req._srTiming.dbMs.toFixed(0)}ms/${req._srTiming.dbOps}q` : '';
  return `[timing] ${req.method} ${safeRoute(req)} ${statusCode} ${ms}ms${db}`;
}

function slowRequestLog({ minMs = 250, log = (line) => console.log(line), now = Date.now } = {}) {
  return (req, res, next) => {
    const t0 = now();
    res.on('finish', () => {
      const ms = now() - t0;
      if (ms >= minMs) {
        try {
          log(timingLine(req, res.statusCode, ms));
        } catch {
          /* logging must never break the response */
        }
      }
    });
    next();
  };
}

module.exports = { slowRequestLog, timingLine };
