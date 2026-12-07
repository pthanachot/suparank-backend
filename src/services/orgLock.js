/**
 * A short-lived, cross-process mutex keyed by a string, backed by a unique
 * index in MongoDB (no replica-set transactions needed).
 *
 * Sitemap test report (2026-12-07) S7: four parallel "add sitemap" requests on
 * a 2-sitemap plan all passed the count-then-create check and created 4. The
 * check and the create now run inside withLock(`sitemap-create:<org>`), so
 * they happen one request at a time per organization.
 *
 * A lock row expires on its own (expiresAt), so a crashed holder can never
 * block the org for longer than ttlMs. Waiters retry for up to waitMs, then
 * get LockBusyError.
 */

const mongoose = require('mongoose');

const orgLockSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  owner: { type: String, required: true },
  expiresAt: { type: Date, required: true },
});
// Mongo's TTL monitor also cleans expired rows (about once a minute); the
// acquire path below does not depend on it.
orgLockSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const OrgLock = mongoose.models.OrgLock || mongoose.model('OrgLock', orgLockSchema);

class LockBusyError extends Error {
  constructor(key) {
    super(`Lock busy: ${key}`);
    this.name = 'LockBusyError';
    this.code = 'LOCK_BUSY';
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function acquire(key, owner, ttlMs) {
  const now = new Date();
  // Take over an expired lock atomically (only one taker matches).
  const tookOver = await OrgLock.findOneAndUpdate(
    { key, expiresAt: { $lte: now } },
    { $set: { owner, expiresAt: new Date(now.getTime() + ttlMs) } },
    { new: true },
  );
  if (tookOver) return true;
  try {
    await OrgLock.create({ key, owner, expiresAt: new Date(now.getTime() + ttlMs) });
    return true;
  } catch (err) {
    if (err && err.code === 11000) return false; // held by someone else
    throw err;
  }
}

/**
 * Run fn() while holding the lock `key`. Retries every ~50-100 ms for up to
 * waitMs, then throws LockBusyError. The lock is released when fn settles.
 */
async function withLock(key, fn, { ttlMs = 60000, waitMs = 10000 } = {}) {
  const owner = new mongoose.Types.ObjectId().toString();
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (await acquire(key, owner, ttlMs)) break;
    if (Date.now() >= deadline) throw new LockBusyError(key);
    await sleep(50 + Math.floor(Math.random() * 50));
  }
  try {
    return await fn();
  } finally {
    await OrgLock.deleteOne({ key, owner }).catch(() => {});
  }
}

module.exports = { withLock, LockBusyError, OrgLock };
