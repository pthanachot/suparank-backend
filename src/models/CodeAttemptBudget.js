const mongoose = require('mongoose');

/**
 * Daily budget of 6-digit code checks per address and purpose (V-BA-3).
 * VerificationCode rows reset `attempts` on every reissue and vanish after
 * 15 min, so they cannot bound guesses across codes; this row outlives them.
 * The TTL removes it when its window ends.
 */
const codeAttemptBudgetSchema = new mongoose.Schema({
  email: { type: String, required: true, lowercase: true, trim: true },
  type: { type: String, required: true, enum: ['signup', 'password_reset'] },
  attempts: { type: Number, default: 0 },
  windowEndsAt: { type: Date, required: true },
});

codeAttemptBudgetSchema.index({ email: 1, type: 1 }, { unique: true });
codeAttemptBudgetSchema.index({ windowEndsAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('CodeAttemptBudget', codeAttemptBudgetSchema);
