const mongoose = require('mongoose');

const verificationCodeSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true },
    code: { type: String, required: true },
    type: {
      type: String,
      required: true,
      enum: ['signup', 'password_reset'],
    },
    expiresAt: { type: Date, required: true },
    lastSentAt: { type: Date, default: Date.now },
    attempts: { type: Number, default: 0 },
  },
  { timestamps: true }
);

// One live code per address and purpose. The unique key is what makes the
// 60 s resend throttle atomic: a parallel insert fails with E11000 (D2).
verificationCodeSchema.index({ email: 1, type: 1 }, { unique: true });
verificationCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/**
 * Boot step: the {email,type} index used to be non-unique. Remove duplicate
 * rows (keep the newest) and rebuild the index as unique. Rows live 15 min,
 * so dropping older duplicates loses nothing that matters.
 */
verificationCodeSchema.statics.ensureUniqueIndex = async function ensureUniqueIndex() {
  const dups = await this.aggregate([
    { $sort: { updatedAt: -1 } },
    { $group: { _id: { email: '$email', type: '$type' }, ids: { $push: '$_id' }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
  ]);
  const extra = dups.flatMap((d) => d.ids.slice(1));
  if (extra.length) await this.deleteMany({ _id: { $in: extra } });
  await this.syncIndexes();
  return extra.length;
};

module.exports = mongoose.model('VerificationCode', verificationCodeSchema);
