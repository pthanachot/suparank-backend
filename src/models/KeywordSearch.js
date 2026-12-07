const mongoose = require('mongoose');

// KR trust fix (B): the vendor's average backlink profile of the top results.
const avgBacklinksSchema = new mongoose.Schema({
  backlinks: { type: Number, default: null },
  referringDomains: { type: Number, default: null },
  rank: { type: Number, default: null },
}, { _id: false });

const keywordItemSchema = new mongoose.Schema({
  keyword: { type: String, required: true },
  // KR trust fix (B): null = the vendor sent no value (a real 0 stays 0).
  searchVolume: { type: Number, default: null },
  // KR-07 / KR-50: null = the vendor sent no value. Rows cached before this
  // change hold 0 / 'informational' for missing data and age out within the
  // 14-day TTL; normalizeStoredItem (keywordService) maps them on the way out.
  keywordDifficulty: { type: Number, default: null },
  cpc: { type: Number, default: null },
  searchIntent: { type: String, default: null },
  secondaryIntents: { type: [String], default: [] },
  // Entries may be null: a month the vendor has no figure for.
  monthlySearches: { type: [Number], default: [] },
  // KR-36: "YYYY-MM" for each monthlySearches entry; [] when unknown.
  monthlyPeriods: { type: [String], default: [] },
  serpFeatures: { type: [String], default: [] },
  isQuestion: { type: Boolean, default: false },
  coreKeyword: { type: String, default: null },
  // Vendor item depth: seed 0, related rows 1..2.
  depth: { type: Number, default: null },
  avgBacklinks: { type: avgBacklinksSchema, default: null },
}, { _id: false });

const keywordSearchSchema = new mongoose.Schema({
  seedKeyword: { type: String, required: true, trim: true, lowercase: true },
  country: { type: String, default: 'US', uppercase: true },
  seedMetrics: { type: keywordItemSchema, default: null },
  relatedKeywords: { type: [keywordItemSchema], default: [] },
  totalCount: { type: Number, default: 0 },
  // KR agency H4: the row format this cache entry was written in. Entries
  // without it predate 6 Dec 2026 (a missing volume stored as 0, no secondary
  // intents, no phrase-match rows); a paid search refetches them instead of
  // serving them. No default, so old documents read as missing.
  rowsVersion: { type: Number },
  fetchedAt: { type: Date, default: Date.now },
}, { timestamps: true });

keywordSearchSchema.index({ seedKeyword: 1, country: 1 }, { unique: true });
keywordSearchSchema.index({ fetchedAt: 1 }, { expireAfterSeconds: 1209600 });

module.exports = mongoose.model('KeywordSearch', keywordSearchSchema);
