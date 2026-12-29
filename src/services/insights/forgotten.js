'use strict';

/**
 * Accounts and visitors that were deleted a moment ago. A buffer that still
 * holds something of them, or a browser that still has its cookie, must not
 * write them again. After 10 minutes the token is refused anyway and every
 * buffer is long empty.
 */
const KEEP_MS = 10 * 60 * 1000;
const gone = new Map(); // id (string) -> when

function forget(ids) {
  const now = Date.now();
  for (const [id, at] of gone) if (now - at > KEEP_MS) gone.delete(id);
  for (const id of ids) if (id) gone.set(String(id), now);
}

function isForgotten(id) {
  if (!id || !gone.size) return false;
  const at = gone.get(String(id));
  return at !== undefined && Date.now() - at <= KEEP_MS;
}

/** Test seam. */
const _reset = () => gone.clear();

module.exports = { forget, isForgotten, KEEP_MS, _reset };
