const mongoose = require('mongoose');

const keywordItemSchema = new mongoose.Schema({
  keyword: { type: String, required: true },
  searchVolume: { type: Number, default: 0 },
  // KR-07 / KR-50: null = the vendor sent no value. Rows cached before this
  // change hold 0 / 'informational' for missing data and age out within the
  // 14-day TTL.
  keywordDifficulty: { type: Number, default: null },
  cpc: { type: Number, default: 0 },
  searchIntent: { type: String, default: null },
  monthlySearches: { type: [Number], default: [] },
  // KR-36: "YYYY-MM" for each monthlySearches entry; [] when unknown.
  monthlyPeriods: { type: [String], default: [] },
  serpFeatures: { type: [String], default: [] },
  isQuestion: { type: Boolean, default: false },
}, { _id: false });

const keywordSearchSchema = new mongoose.Schema({
  seedKeyword: { type: String, required: true, trim: true, lowercase: true },
  country: { type: String, default: 'US', uppercase: true },
  seedMetrics: { type: keywordItemSchema, default: null },
  relatedKeywords: { type: [keywordItemSchema], default: [] },
  totalCount: { type: Number, default: 0 },
  fetchedAt: { type: Date, default: Date.now },
}, { timestamps: true });

keywordSearchSchema.index({ seedKeyword: 1, country: 1 }, { unique: true });
keywordSearchSchema.index({ fetchedAt: 1 }, { expireAfterSeconds: 1209600 });

module.exports = mongoose.model('KeywordSearch', keywordSearchSchema);
