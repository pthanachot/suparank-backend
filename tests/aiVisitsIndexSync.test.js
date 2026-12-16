/**
 * Boot-time index sync for the AI Visits models (src/config/database.js
 * connectDB) against an in-memory MongoDB. autoIndex is turned off so the
 * test proves connectDB builds them:
 *   - AiVisitDay {siteId, day} and AiVisitPage {siteId, day, path} are unique:
 *     two replicas upserting the same day can never create two rows.
 *   - AiVisitSite publicKey / secretHash / {workspaceId, host} are unique.
 *   - Day rows expire after 400 days and page rows after 120 days (TTL).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const mongoose = require('mongoose');

const SRC = path.join(__dirname, '..', 'src');

let mongod = null;

before(async () => {
  if (process.env.MONGO_TEST_URI) {
    process.env.MONGODB_URI = process.env.MONGO_TEST_URI;
  } else {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    mongod = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongod.getUri();
  }
  process.env.DB_NAME = 'aiv_index_sync_test';
  delete process.env.EXPECTED_DB_HOST;
  mongoose.set('autoIndex', false);
  const { connectDB } = require(path.join(SRC, 'config/database.js'));
  await connectDB();
});

after(async () => {
  await mongoose.connection.db.dropDatabase().catch(() => {});
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const indexesOf = async (model) => model.collection.indexes();
const sameKey = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const oid = () => new mongoose.Types.ObjectId();

describe('connectDB syncs the AI Visits indexes', () => {
  it('AiVisitDay: unique {siteId, day} and a 400 day TTL', async () => {
    const AiVisitDay = require(path.join(SRC, 'models/AiVisitDay.js'));
    const idx = await indexesOf(AiVisitDay);
    assert.ok(idx.some((i) => i.unique && sameKey(i.key, { siteId: 1, day: 1 })), 'unique siteId+day');
    const ttl = idx.find((i) => typeof i.expireAfterSeconds === 'number');
    assert.ok(ttl, 'a TTL index');
    assert.equal(ttl.expireAfterSeconds, 400 * 24 * 3600);

    const siteId = oid();
    await AiVisitDay.collection.insertOne({ siteId, day: '2026-12-16', hits: 1 });
    await assert.rejects(() => AiVisitDay.collection.insertOne({ siteId, day: '2026-12-16', hits: 2 }), /E11000/);
  });

  it('AiVisitPage: unique {siteId, day, path} and a 120 day TTL', async () => {
    const AiVisitPage = require(path.join(SRC, 'models/AiVisitPage.js'));
    const idx = await indexesOf(AiVisitPage);
    assert.ok(idx.some((i) => i.unique && sameKey(i.key, { siteId: 1, day: 1, path: 1 })), 'unique siteId+day+path');
    const ttl = idx.find((i) => typeof i.expireAfterSeconds === 'number');
    assert.ok(ttl, 'a TTL index');
    assert.equal(ttl.expireAfterSeconds, 120 * 24 * 3600);
  });

  it('AiVisitSite: unique keys and one row per workspace and host', async () => {
    const AiVisitSite = require(path.join(SRC, 'models/AiVisitSite.js'));
    const idx = await indexesOf(AiVisitSite);
    assert.ok(idx.some((i) => i.unique && sameKey(i.key, { publicKey: 1 })), 'unique publicKey');
    assert.ok(idx.some((i) => i.unique && sameKey(i.key, { secretHash: 1 })), 'unique secretHash');
    assert.ok(idx.some((i) => i.unique && sameKey(i.key, { workspaceId: 1, host: 1 })), 'unique workspaceId+host');
  });
});
