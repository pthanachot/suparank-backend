'use strict';

/** A failure the visitor may read: the controller answers `status` with `message` as it is. */
function clientError(status, message) {
  const err = new Error(message);
  err.clientStatus = status;
  return err;
}

module.exports = { clientError };
