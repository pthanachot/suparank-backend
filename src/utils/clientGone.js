/**
 * QA R5 E1: run `fn` once when the client goes away before this response is
 * finished (Stop / Esc, an in-app exit, a reload, a closed tab).
 *
 * `req.on('close')` never fires in a route handler here. express.json() has
 * read the request body before the handler runs, so the request stream is
 * already over and its 'close' has passed by the time the handler listens.
 * Checked on Node 22 with Express 4: neither a client that aborts mid-stream
 * nor a normal end fires it (B35 found the same for the audits). The RESPONSE
 * closing before we ended it is the real signal; after a normal end it also
 * closes, with writableEnded set, which is ignored here.
 *
 * A client that left before this is called (during the handler's awaited
 * setup) is reported at once: that close has passed too, but the response is
 * already destroyed and not ended.
 *
 * A test double without a response emitter falls back to the request's
 * listener, so the controller tests that fire a captured close keep working.
 */
function onClientGone(req, res, fn) {
  let fired = false;
  const handle = () => {
    if (fired || (res && res.writableEnded)) return;
    fired = true;
    fn();
  };
  if (res && typeof res.on === 'function') {
    res.on('close', handle);
    if (res.destroyed) handle();
  } else if (req && typeof req.on === 'function') {
    req.on('close', handle);
  }
}

module.exports = { onClientGone };
