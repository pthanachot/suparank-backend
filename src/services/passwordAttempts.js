/**
 * One per-account budget for password guesses (D13), shared by login and the
 * re-auth checks in Settings (change password, email change, delete account),
 * so a stolen session cannot guess faster than the login form allows.
 */
const User = require('../models/User');

const LOCK_AFTER_FAILURES = 5;
const LOCK_MS = 30 * 60 * 1000;

/**
 * Reserve one attempt atomically, before bcrypt runs. Matches only an
 * unlocked account (no lock, or an expired one). An expired lock restarts the
 * counter at 1; the 5th failure locks for 30 min. Resolves to null when locked.
 */
function reserveLoginAttempt(userId) {
  const now = new Date();
  const lockExpired = {
    $and: [
      { $ne: [{ $ifNull: ['$lockUntil', null] }, null] },
      { $lte: ['$lockUntil', now] },
    ],
  };
  return User.findOneAndUpdate(
    { _id: userId, $or: [{ lockUntil: null }, { lockUntil: { $lte: now } }] },
    [
      {
        $set: {
          failedLoginAttempts: {
            $cond: [lockExpired, 1, { $add: [{ $ifNull: ['$failedLoginAttempts', 0] }, 1] }],
          },
          lockUntil: { $cond: [lockExpired, null, '$lockUntil'] },
        },
      },
      {
        $set: {
          lockUntil: {
            $cond: [
              { $gte: ['$failedLoginAttempts', LOCK_AFTER_FAILURES] },
              new Date(now.getTime() + LOCK_MS),
              '$lockUntil',
            ],
          },
        },
      },
    ],
    { new: true, projection: { _id: 1 } }
  );
}

/** Right password: clear the counter the reservation bumped. */
function clearLoginFailures(userId, extraSet = {}) {
  return User.updateOne(
    { _id: userId },
    { $set: { failedLoginAttempts: 0, ...extraSet }, $unset: { lockUntil: 1 } }
  );
}

const LOCKED_BODY = Object.freeze({
  error: 'Too many wrong passwords. Try again in 30 minutes or reset your password.',
  code: 'ACCOUNT_LOCKED',
});

/**
 * Check `password` against `user` (a User document) through the shared budget.
 * @returns {Promise<'ok'|'wrong'|'locked'>}
 */
async function verifyPasswordWithBudget(user, password) {
  const reserved = user.isLocked() ? null : await reserveLoginAttempt(user._id);
  if (!reserved) return 'locked';
  const ok = await user.comparePassword(password);
  if (!ok) return 'wrong';
  await clearLoginFailures(user._id);
  return 'ok';
}

module.exports = {
  reserveLoginAttempt,
  clearLoginFailures,
  verifyPasswordWithBudget,
  LOCKED_BODY,
  LOCK_AFTER_FAILURES,
  LOCK_MS,
};
