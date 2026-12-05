const mongoose = require('mongoose');

const serpResultSchema = new mongoose.Schema({
  position: { type: Number },
  domain: { type: String },
  title: { type: String },
  link: { type: String },
  snippet: { type: String },
  // KR retest A2: how many sitelinks Google showed under this result (a brand
  // signal for isNavigationalSerp). Absent, not 0, on rows stored before it
  // existed: isNavigationalSerp reads that as "unknown". No default, so keep it.
  sitelinks: { type: Number },
}, { _id: false });

const paaQuestionSchema = new mongoose.Schema({
  question: { type: String },
  snippet: { type: String },
  link: { type: String },
}, { _id: false });

// KR retest A2: the SERP's knowledge panel (Serper `knowledgeGraph`), kept for
// its website, a brand signal. Not sent to the client.
const knowledgeGraphSchema = new mongoose.Schema({
  title: { type: String },
  type: { type: String },
  website: { type: String },
}, { _id: false });

const keywordDetailSchema = new mongoose.Schema({
  keyword: { type: String, required: true, trim: true, lowercase: true },
  country: { type: String, default: 'US', uppercase: true },
  serpResults: { type: [serpResultSchema], default: [] },
  paaQuestions: { type: [paaQuestionSchema], default: [] },
  // null = no panel, or a row stored before this field existed.
  knowledgeGraph: { type: knowledgeGraphSchema, default: null },
  fetchedAt: { type: Date, default: Date.now },
}, { timestamps: true });

keywordDetailSchema.index({ keyword: 1, country: 1 }, { unique: true });
keywordDetailSchema.index({ fetchedAt: 1 }, { expireAfterSeconds: 1209600 });

module.exports = mongoose.model('KeywordDetail', keywordDetailSchema);
