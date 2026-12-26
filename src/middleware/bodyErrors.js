/**
 * A request body we cannot read: broken JSON, too large, an unknown charset or
 * compression, or a client that left in the middle. Mounted before the app's
 * own error handler.
 *
 * The parser's message quotes what the visitor typed, so neither the log nor
 * the answer may use it: only `type`, which is a fixed word of body-parser.
 */
const BODY_ERROR = /^(?:entity|encoding|charset|request|parameters|querystring)\./;

module.exports = function bodyErrors(err, req, res, next) {
  const type = err && typeof err.type === 'string' ? err.type : '';
  const status = Number(err && err.status);
  if (!BODY_ERROR.test(type) || !(status >= 400 && status < 500) || res.headersSent) return next(err);
  if (type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large', code: 'PAYLOAD_TOO_LARGE' });
  console.warn(`[body] ${type}`);
  return res.status(status).json({ status: 'error', code: 'BAD_BODY', message: 'The request body could not be read.' });
};
