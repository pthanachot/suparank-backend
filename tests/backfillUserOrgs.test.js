/**
 * wl-fix ORG-15: backfillUserOrgs is a dry run by default and only promotes
 * bootstrap-era orgs without members. In-memory Mongo.
 *   node --test tests/backfillUserOrgs.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const { runBackfill } = require('../src/scripts/backfillUserOrgs');

const { ObjectId } = mongoose.Types;
const quiet = { log() {}, error() {} };

before(async () => { await connect(); });
after(async () => { await disconnect(); });
beforeEach(async () => { await clear(); });

let n = 0;
async function user() {
  n++;
  return User.create({ _id: new ObjectId(), userId: 800 + n, email: `u${n}@t.test`, password: 'x', status: 'active', tokenVersion: 0 });
}
async function org(ownerId, createdAt) {
  n++;
  const r = await Organization.collection.insertOne({ name: `O${n}`, slug: `o-${n}`, ownerId, isPersonal: false, createdAt, updatedAt: createdAt });
  return r.insertedId;
}

describe('backfillUserOrgs', () => {
  it('dry run writes nothing', async () => {
    const a = await user();
    const old = await org(a._id, new Date('2026-05-01'));
    await user(); // stranded: would be healed
    const healed = [];
    const r = await runBackfill({ log: quiet, ensureUserHasOrg: async (u) => { healed.push(u._id); return { org: { _id: 'x', name: 'x' } }; } });
    assert.equal(r.wouldPromote, 1);
    assert.equal(r.wouldHeal, 1);
    assert.deepEqual(healed, []);
    assert.equal((await Organization.findById(old).lean()).isPersonal, false);
  });

  it('--apply promotes only a bootstrap-era org without members', async () => {
    const a = await user();
    const oldEmpty = await org(a._id, new Date('2026-05-01'));
    const b = await user();
    const oldTeam = await org(b._id, new Date('2026-05-01'));
    await OrgMember.collection.insertOne({ organizationId: oldTeam, ownerId: b._id, userId: new ObjectId(), role: 'editor', status: 'active' });
    const c = await user();
    const recent = await org(c._id, new Date('2026-09-01')); // createOrganization era: never promoted

    const r = await runBackfill({ apply: true, log: quiet, ensureUserHasOrg: async () => null });
    assert.equal(r.promoted, 1);
    assert.equal((await Organization.findById(oldEmpty).lean()).isPersonal, true);
    assert.equal((await Organization.findById(oldTeam).lean()).isPersonal, false);
    assert.equal((await Organization.findById(recent).lean()).isPersonal, false);
  });

  it('never provisions a deleted or pending-deletion account', async () => {
    n++;
    await User.create({ _id: new ObjectId(), userId: 900 + n, email: `d${n}@t.test`, password: 'x', status: 'deleted', tokenVersion: 0 });
    const healed = [];
    await runBackfill({ apply: true, log: quiet, ensureUserHasOrg: async (u) => { healed.push(u._id); return null; } });
    assert.deepEqual(healed, []);
  });
});
