/**
 * Keyword history reads the saved row counts in one question. The numbers are
 * compared with the old way, one findOne per search, on the same data.
 *
 * Run: node --test tests/keywords/history-counts.test.js
 */

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('../helpers/memoryMongo');
const KeywordSearch = require('../../src/models/KeywordSearch');
const KeywordResearchHistory = require('../../src/models/KeywordResearchHistory');
const { getSearchHistory } = require('../../src/controllers/keywordController');

const { ObjectId } = mongoose.Types;
const workspaceId = new ObjectId();

before(async () => { await connect(); await KeywordSearch.init(); }, { timeout: 300000 });
after(async () => { await disconnect(); });
beforeEach(async () => { await clear(); });

const res = () => ({
  statusCode: 200,
  body: null,
  status(c) { this.statusCode = c; return this; },
  json(b) { this.body = b; return this; },
});

/** As it was before. */
async function oneByOne() {
  const entries = await KeywordResearchHistory.find({ workspaceId }).sort({ searchedAt: -1 }).limit(50).lean();
  return Promise.all(entries.map(async (e) => {
    const cached = await KeywordSearch.findOne({ seedKeyword: e.seedKeyword, country: e.country }).select('totalCount').lean();
    return cached?.totalCount ?? 0;
  }));
}

async function history() {
  const finds = [];
  const real = [KeywordSearch.find, KeywordSearch.findOne];
  KeywordSearch.find = function find(...args) { finds.push('find'); return real[0].apply(this, args); };
  KeywordSearch.findOne = function findOne(...args) { finds.push('findOne'); return real[1].apply(this, args); };
  try {
    const r = res();
    await getSearchHistory({ workspace: { _id: workspaceId } }, r);
    assert.equal(r.statusCode, 200);
    return { searches: r.body.searches, finds };
  } finally {
    [KeywordSearch.find, KeywordSearch.findOne] = real;
  }
}

test('the same counts as one read per search: capitals, spaces, countries, missing rows', async () => {
  await KeywordSearch.create([
    { seedKeyword: 'best crm', country: 'US', totalCount: 120 },
    { seedKeyword: 'best crm', country: 'GB', totalCount: 40 },
    { seedKeyword: 'coffee  maker', country: 'US', totalCount: 7 },
    { seedKeyword: 'straße', country: 'DE', totalCount: 9 },
    { seedKeyword: 'zero rows', country: 'US', totalCount: 0 },
    { seedKeyword: 'nobody asked', country: 'US', totalCount: 999 },
  ]);
  // Written past the model, so that a row from before its rules is in there too.
  const at = Date.now();
  await KeywordResearchHistory.collection.insertMany([
    ['best crm', 'US'], ['Best CRM ', 'us'], ['best crm', 'GB'], ['best crm', 'FR'],
    ['coffee  maker', 'US'], ['coffee maker', 'US'], ['straße', 'DE'], ['zero rows', 'US'], ['never saved', 'US'],
  ].map(([seedKeyword, country], i) => ({ workspaceId, seedKeyword, country, searchedAt: new Date(at - i * 1000) })));

  const before_ = await oneByOne();
  const { searches, finds } = await history();
  assert.deepEqual(searches.map((s) => s.totalCount), before_);
  assert.deepEqual(before_, [120, 120, 40, 0, 7, 0, 9, 0, 0], 'the old way finds these rows');
  assert.deepEqual(finds, ['find'], 'one question for the whole list');
});

test('no searches yet: nothing is asked', async () => {
  const { searches, finds } = await history();
  assert.deepEqual(searches, []);
  assert.deepEqual(finds, []);
});
