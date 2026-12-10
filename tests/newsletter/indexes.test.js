/**
 * Boot-time index sync for the newsletter (src/config/database.js connectDB)
 * against an in-memory MongoDB: the indexes the send worker and the
 * suppression rules rely on exist after boot, and the rolling send-budget
 * count is served by the partial sentAt index (no collection scan).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const mongoose = require('mongoose');

const SRC = path.join(__dirname, '..', '..', 'src');

let mongod = null;

before(async () => {
  if (process.env.MONGO_TEST_URI) {
    process.env.MONGODB_URI = process.env.MONGO_TEST_URI;
  } else {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    mongod = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongod.getUri();
  }
  process.env.DB_NAME = 'newsletter_index_test';
  delete process.env.EXPECTED_DB_HOST;
  const { connectDB } = require(path.join(SRC, 'config/database.js'));
  await connectDB();
});

after(async () => {
  await mongoose.connection.db.dropDatabase().catch(() => {});
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const keysOf = async (model) => (await model.collection.indexes()).map((i) => ({ key: i.key, unique: !!i.unique, partial: i.partialFilterExpression || null }));

describe('connectDB syncs the newsletter indexes', () => {
  it('NewsletterSend: unique (campaignId, subscriberId), subscriberId, partial sentAt', async () => {
    const Send = require(path.join(SRC, 'models/NewsletterSend.js'));
    const idx = await keysOf(Send);
    assert.ok(idx.some((i) => i.unique && i.key.campaignId === 1 && i.key.subscriberId === 1), 'unique campaign+subscriber');
    assert.ok(idx.some((i) => i.key.subscriberId === 1 && i.key.createdAt === -1), 'by subscriber');
    assert.ok(idx.some((i) => i.key.sentAt === -1 && i.partial && i.partial.status === 'sent'), 'partial sentAt');
  });

  it('NewsletterSubscriber: unique email and unsubToken, signups by source', async () => {
    const Sub = require(path.join(SRC, 'models/NewsletterSubscriber.js'));
    const idx = await keysOf(Sub);
    assert.ok(idx.some((i) => i.unique && i.key.email === 1));
    assert.ok(idx.some((i) => i.unique && i.key.unsubToken === 1));
    assert.ok(idx.some((i) => i.key.source === 1 && i.key.createdAt === -1), 'growth: source + createdAt');
  });

  it('phase 2: unique segment names, one enrollment per person, asset and series indexes', async () => {
    const Segment = require(path.join(SRC, 'models/NewsletterSegment.js'));
    const Enrollment = require(path.join(SRC, 'models/NewsletterAutomationEnrollment.js'));
    const Automation = require(path.join(SRC, 'models/NewsletterAutomation.js'));
    const Asset = require(path.join(SRC, 'models/NewsletterAsset.js'));
    assert.ok((await keysOf(Segment)).some((i) => i.unique && i.key.nameKey === 1), 'unique segment nameKey');
    const enr = await keysOf(Enrollment);
    assert.ok(enr.some((i) => i.unique && i.key.automationId === 1 && i.key.subscriberId === 1), 'unique enrollment');
    assert.ok(enr.some((i) => i.key.automationId === 1 && i.key.status === 1 && i.key.nextAt === 1), 'due enrollments');
    assert.ok((await keysOf(Automation)).some((i) => i.unique && i.key.key === 1), 'one series per key');
    assert.ok((await keysOf(Asset)).some((i) => i.key.createdAt === -1), 'assets by date');
  });

  it('NewsletterSuppression: unique emailHash', async () => {
    const Sup = require(path.join(SRC, 'models/NewsletterSuppression.js'));
    const idx = await keysOf(Sup);
    assert.ok(idx.some((i) => i.unique && i.key.emailHash === 1));
    await Sup.create({ emailHash: Sup.hashEmail('a@b.co') });
    await assert.rejects(Sup.create({ emailHash: Sup.hashEmail('A@B.co ') }), (e) => e.code === 11000);
  });

  it('the rolling budget count uses the sentAt index', async () => {
    const Send = require(path.join(SRC, 'models/NewsletterSend.js'));
    const plan = await Send.collection
      .find({ status: 'sent', sentAt: { $gt: new Date(Date.now() - 60000) } })
      .explain('queryPlanner');
    const text = JSON.stringify(plan.queryPlanner.winningPlan);
    assert.ok(text.includes('IXSCAN') && text.includes('sentAt'), text);
    assert.ok(!text.includes('COLLSCAN'), text);
  });
});
