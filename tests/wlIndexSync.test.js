/**
 * Boot-time index sync for the white-label models (src/config/database.js
 * connectDB) against an in-memory MongoDB:
 *   - EmailSenderDomain: one record per org + domain, and at most one
 *     VERIFIED claim per domain (pending claims never squat, D25).
 *   - ClientCheckoutIntent: at most one OPEN intent per workspace (SAAS-6).
 * autoIndex is turned off so the test proves connectDB builds them.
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
  process.env.DB_NAME = 'wl_index_sync_test';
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

const keysOf = async (model) =>
  (await model.collection.indexes()).map((i) => ({
    key: i.key,
    unique: !!i.unique,
    partial: i.partialFilterExpression || null,
  }));

const oid = () => new mongoose.Types.ObjectId();

describe('connectDB syncs the white-label indexes', () => {
  it('EmailSenderDomain: unique org+domain and a partial unique index on verified domains', async () => {
    const ESD = require(path.join(SRC, 'models/EmailSenderDomain.js'));
    const idx = await keysOf(ESD);
    assert.ok(idx.some((i) => i.unique && i.key.organizationId === 1 && i.key.domain === 1), 'unique org+domain');
    assert.ok(
      idx.some((i) => i.unique && i.key.domain === 1 && i.partial && i.partial.status === 'verified'),
      'partial unique verified domain'
    );

    // Two pending claims by different orgs are fine.
    await ESD.create({ domain: 'mail.acme.test', organizationId: oid(), status: 'pending' });
    await ESD.create({ domain: 'mail.acme.test', organizationId: oid(), status: 'pending' });
    // The first verified claim wins, the second is refused by the index.
    await ESD.create({ domain: 'mail.acme.test', organizationId: oid(), status: 'verified' });
    await assert.rejects(
      ESD.create({ domain: 'mail.acme.test', organizationId: oid(), status: 'verified' }),
      (e) => e.code === 11000
    );
  });

  it('ClientCheckoutIntent: one open intent per workspace', async () => {
    const Intent = require(path.join(SRC, 'models/ClientCheckoutIntent.js'));
    const idx = await keysOf(Intent);
    assert.ok(
      idx.some((i) => i.unique && i.key.workspaceId === 1 && i.partial && i.partial.status === 'open'),
      'partial unique open intent per workspace'
    );

    const base = () => ({
      organizationId: oid(),
      agencyPlanId: oid(),
      priceId: 'price_x',
      connectedAccountId: 'acct_x',
      email: 'client@example.test',
      expiresAt: new Date(Date.now() + 3600e3),
    });
    const workspaceId = oid();
    await Intent.create({ ...base(), workspaceId, status: 'open' });
    await assert.rejects(Intent.create({ ...base(), workspaceId, status: 'open' }), (e) => e.code === 11000);
    // Closed intents and self-serve intents (no workspace) never collide.
    await Intent.create({ ...base(), workspaceId, status: 'expired' });
    await Intent.create({ ...base(), workspaceId: null, status: 'open' });
    await Intent.create({ ...base(), workspaceId: null, status: 'open' });
  });
});
