/**
 * Privacy retention of the P17 repeat-signup signals (px/SPEC.md P17; the
 * Privacy page promises 12 months after deletion, then removal).
 *
 * accountDeletion.purgeExpiredDeletedAccountSignals against an in-memory
 * Mongo: which rows lose emailCanonicalHash / signupDeviceId (and any stray
 * signupIpHash / emailCanonical), which rows are left alone, the updatedAt
 * fallback for rows without deletedAt, idempotency, and the daily cron wiring
 * in src/index.js.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const db = require('./aiTracker/helpers/db');
const User = require('../src/models/User');
const accountDeletion = require('../src/services/accountDeletion');

const {
  DELETED_SIGNAL_RETENTION_MONTHS,
  DELETED_SIGNAL_FIELDS,
  deletedSignalCutoff,
  purgeExpiredDeletedAccountSignals,
} = accountDeletion;

const NOW = new Date('2026-12-18T04:25:00.000Z');
const daysBefore = (date, days) => new Date(date.getTime() - days * 24 * 60 * 60 * 1000);
const CUTOFF = deletedSignalCutoff(NOW);

const SIGNALS = {
  emailCanonicalHash: 'hmac-of-the-address',
  signupDeviceId: 'deviceAAAAAAAAAAAAAAAAAAAAAAA1',
};

let nextUserId = 1;
async function insertUser(fields) {
  const doc = {
    userId: nextUserId,
    email: `deleted+${nextUserId}@invalid`,
    createdAt: daysBefore(NOW, 900),
    updatedAt: daysBefore(NOW, 900),
    ...fields,
  };
  nextUserId++;
  // The raw driver: Mongoose would overwrite updatedAt.
  const { insertedId } = await User.collection.insertOne(doc);
  return insertedId;
}
const rowOf = (id) => User.collection.findOne({ _id: id });

before(async () => {
  await db.connect();
  await User.init();
}, { timeout: 120000 });

after(async () => {
  await db.disconnect();
});

beforeEach(async () => {
  await db.clear();
});

describe('deletedSignalCutoff', () => {
  it('is 12 calendar months before now', () => {
    assert.equal(DELETED_SIGNAL_RETENTION_MONTHS, 12);
    assert.equal(CUTOFF.toISOString(), '2025-12-18T04:25:00.000Z');
    assert.equal(NOW.toISOString(), '2026-12-18T04:25:00.000Z', 'now is not changed');
  });

  it('covers the email HMAC, the device id and any stray address or IP hash', () => {
    assert.deepEqual([...DELETED_SIGNAL_FIELDS].sort(), ['emailCanonical', 'emailCanonicalHash', 'signupDeviceId', 'signupIpHash']);
  });
});

describe('purgeExpiredDeletedAccountSignals', () => {
  it('removes the signals from accounts deleted more than 12 months ago and keeps everything else on them', async () => {
    const old = await insertUser({ status: 'deleted', deletedAt: daysBefore(CUTOFF, 1), ...SIGNALS, signupIpHash: 'stray-ip-hash' });
    const r = await purgeExpiredDeletedAccountSignals({ now: NOW });
    assert.equal(r.purged, 1);
    assert.equal(r.cutoff.toISOString(), CUTOFF.toISOString());

    const row = await rowOf(old);
    for (const field of DELETED_SIGNAL_FIELDS) assert.equal(field in row, false, `${field} removed`);
    assert.equal(row.status, 'deleted', 'the row itself stays');
    assert.equal(row.email, 'deleted+1@invalid');
    assert.equal(row.deletedAt.toISOString(), daysBefore(CUTOFF, 1).toISOString(), 'deletion time kept');
  });

  it('keeps the signals for 12 months: exactly at the cutoff they go, one day inside they stay', async () => {
    const atCutoff = await insertUser({ status: 'deleted', deletedAt: CUTOFF, ...SIGNALS });
    const inside = await insertUser({ status: 'deleted', deletedAt: daysBefore(NOW, 364), ...SIGNALS });
    const recent = await insertUser({ status: 'deleted', deletedAt: daysBefore(NOW, 3), ...SIGNALS });

    assert.equal((await purgeExpiredDeletedAccountSignals({ now: NOW })).purged, 1);
    assert.equal((await rowOf(atCutoff)).signupDeviceId, undefined);
    assert.equal((await rowOf(inside)).emailCanonicalHash, SIGNALS.emailCanonicalHash);
    assert.equal((await rowOf(inside)).signupDeviceId, SIGNALS.signupDeviceId);
    assert.equal((await rowOf(recent)).emailCanonicalHash, SIGNALS.emailCanonicalHash);
  });

  it('never touches a live, suspended or pending-deletion account, however old', async () => {
    const ids = [];
    for (const status of ['active', 'suspended', 'pending_deletion']) {
      ids.push(await insertUser({
        status,
        email: `${status}@example.com`,
        emailCanonical: `${status}@example.com`,
        signupIpHash: 'ip-hash',
        deletedAt: daysBefore(CUTOFF, 30),
        ...SIGNALS,
      }));
    }
    assert.equal((await purgeExpiredDeletedAccountSignals({ now: NOW })).purged, 0);
    for (const id of ids) {
      const row = await rowOf(id);
      assert.equal(row.signupDeviceId, SIGNALS.signupDeviceId, row.status);
      assert.equal(row.emailCanonical, `${row.status}@example.com`, row.status);
      assert.equal(row.signupIpHash, 'ip-hash', row.status);
    }
  });

  it('a deleted row without deletedAt is judged on updatedAt, never earlier', async () => {
    const stale = await insertUser({ status: 'deleted', updatedAt: daysBefore(CUTOFF, 10), ...SIGNALS });
    const fresh = await insertUser({ status: 'deleted', updatedAt: daysBefore(NOW, 10), ...SIGNALS });
    const unknown = await insertUser({ status: 'deleted', ...SIGNALS });
    await User.collection.updateOne({ _id: unknown }, { $unset: { updatedAt: 1 } });

    assert.equal((await purgeExpiredDeletedAccountSignals({ now: NOW })).purged, 1);
    assert.equal((await rowOf(stale)).emailCanonicalHash, undefined);
    assert.equal((await rowOf(fresh)).emailCanonicalHash, SIGNALS.emailCanonicalHash);
    assert.equal((await rowOf(unknown)).emailCanonicalHash, SIGNALS.emailCanonicalHash, 'no time at all: kept');
  });

  it('a recent deletedAt wins over an old updatedAt', async () => {
    const id = await insertUser({ status: 'deleted', deletedAt: daysBefore(NOW, 30), updatedAt: daysBefore(CUTOFF, 30), ...SIGNALS });
    assert.equal((await purgeExpiredDeletedAccountSignals({ now: NOW })).purged, 0);
    assert.equal((await rowOf(id)).signupDeviceId, SIGNALS.signupDeviceId);
  });

  it('is idempotent: a second run finds nothing, and rows without signals are not counted', async () => {
    await insertUser({ status: 'deleted', deletedAt: daysBefore(CUTOFF, 1), ...SIGNALS });
    await insertUser({ status: 'deleted', deletedAt: daysBefore(CUTOFF, 1), signupDeviceId: SIGNALS.signupDeviceId });
    await insertUser({ status: 'deleted', deletedAt: daysBefore(CUTOFF, 1) });
    assert.equal((await purgeExpiredDeletedAccountSignals({ now: NOW })).purged, 2);
    assert.equal((await purgeExpiredDeletedAccountSignals({ now: NOW })).purged, 0);
    assert.equal(await User.countDocuments({ status: 'deleted' }), 3, 'no row is deleted');
  });

  it('defaults now to the current time', async () => {
    const id = await insertUser({ status: 'deleted', deletedAt: daysBefore(new Date(), 400), ...SIGNALS });
    assert.equal((await purgeExpiredDeletedAccountSignals()).purged, 1);
    assert.equal((await rowOf(id)).signupDeviceId, undefined);
  });
});

describe('src/index.js cron wiring', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');

  it('runs the cleanup once a day at 04:25 UTC', () => {
    const marker = "cron.schedule('25 4 * * *'";
    const start = src.indexOf(marker);
    assert.ok(start > 0, 'daily schedule found');
    const block = src.slice(start, src.indexOf('}, { timezone', start) + 40);
    assert.match(block, /accountDeletion'\)\.purgeExpiredDeletedAccountSignals\(\)/);
    assert.match(block, /timezone: 'Etc\/UTC'/);
    assert.equal((src.match(/purgeExpiredDeletedAccountSignals\(/g) || []).length, 1);
  });
});
