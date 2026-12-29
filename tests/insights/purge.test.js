/**
 * A deleted account takes its tracking with it: four collections, both
 * buffers, and nothing comes back with the next write.
 */
const h = require('./helpers');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { model, service, vid, ago, person, put } = h;

const { purgeInsights, sweepDeleted } = service('purge');
const buffer = service('usageBuffer');
const counters = service('featureCounters');

const push = (n, user, p = '/pricing') => buffer.push({ v: vid(n), s: 's', w: 'd', u: user ? user.id : null, o: {}, at: Date.now(), e: [{ k: 'pv', t: Date.now(), p, i: 1 }] });
const count = async () => ({
  events: await model('UsageEvent').countDocuments({}), features: await model('FeatureDaily').countDocuments({}),
  visitors: await model('JourneyProfile').countDocuments({ k: 'v' }), accounts: await model('JourneyProfile').countDocuments({ k: { $ne: 'v' } }),
});
const none = { events: 0, features: 0, visitors: 0, accounts: 0 };

/** Two browsers, one of them used before sign-up, and some use of features. */
async function used(user, first) {
  push(first); await buffer.drain();
  push(first, user); push(first + 1, user);
  counters.add(user.id, '', 'editor', 'create', 'ok', 5);
  await buffer.drain(); await counters.drain();
}

before(h.start, { timeout: 120000 });
after(h.db.disconnect);
beforeEach(h.reset);

describe('deleting an account', () => {
  it('removes the rows of this account and leaves everybody else', async () => {
    const [gone, stays] = [await person({ at: new Date() }), await person({ at: new Date() })];
    await used(gone, 1); await used(stays, 3);
    await put('UsageDaily', { d: '2026-01-01', k: 'pv', p: '/', n: '', g: 'anon', w: 'd', c: 5 });
    assert.deepEqual(await count(), { events: 6, features: 2, visitors: 4, accounts: 2 });
    const out = await purgeInsights({ userId: gone._id, orgIds: [gone.org._id] });
    assert.deepEqual(out, { profiles: 3, events: 3, features: 1 });
    assert.deepEqual(await count(), { events: 3, features: 1, visitors: 2, accounts: 1 });
    const text = JSON.stringify([await model('UsageEvent').find({}).lean(), await model('JourneyProfile').find({}).lean(), await model('FeatureDaily').find({}).lean()]);
    for (const s of [gone.id, String(gone.org._id), vid(1), vid(2)]) assert.ok(!text.includes(s), s);
    assert.equal(await model('UsageDaily').countDocuments({}), 1, 'totals hold no person and stay');
  });

  it('also removes the events of the older path (/api/observe) of this account', async () => {
    const [gone, stays] = [await person({ at: new Date() }), await person({ at: new Date() })];
    const old = (p) => ({ event: 'nav_item_clicked', payload: { item: 'home' }, userId: p._id, organizationId: p.org._id, createdAt: new Date() });
    await model('ObservationEvent').collection.insertMany([old(gone), old(gone), old(stays)]);
    await purgeInsights({ userId: gone._id, orgIds: [gone.org._id] });
    assert.deepEqual((await model('ObservationEvent').find({}).lean()).map((r) => String(r.userId)), [stays.id]);
  });

  it('empties both buffers, and nothing comes back afterwards', async () => {
    const p = await person({ at: new Date() });
    await used(p, 1);
    push(1, p); push(2); counters.add(p.id, '', 'editor', 'create', 'ok', 5); counters.add('', String(p.org._id), 'editor', 'create', 'ok', 5);
    await purgeInsights({ userId: p._id, orgIds: [p.org._id] });
    assert.deepEqual([buffer._size(), counters._size()], [0, 0]);
    // A tab that is still open, and a request that was running.
    push(1, p); push(2); counters.add(p.id, '', 'editor', 'create', 'ok', 5);
    await buffer.drain(); await counters.drain();
    assert.deepEqual(await count(), none);
  });

  it('waits for a write that runs at this moment', async () => {
    const p = await person({ at: new Date() });
    await used(p, 1);
    push(1, p); counters.add(p.id, '', 'editor', 'create', 'ok', 5);
    const writes = [buffer.flush(), counters.flush()];
    await purgeInsights({ userId: p._id, orgIds: [p.org._id] });
    await Promise.all(writes);
    await buffer.drain(); await counters.drain();
    assert.deepEqual(await count(), none);
  });

  it('does not make a new row in a job right after it', async () => {
    const p = await person({ at: ago(3) });
    await h.refresh(p);
    await purgeInsights({ userId: p._id });
    await h.refresh(p);
    assert.deepEqual(await count(), none);
  });

  it('does not come back when a job was in the middle of this account', async () => {
    const [gone, stays] = [await person({ at: ago(3) }), await person({ at: ago(3) })];
    await h.refresh(gone, stays);
    const evidence = service('evidence');
    const real = evidence.limits;
    evidence.limits = async (...a) => { await purgeInsights({ userId: gone._id, orgIds: [gone.org._id] }); return real(...a); };
    try { await h.refresh(gone, stays); } finally { evidence.limits = real; }
    assert.deepEqual((await model('JourneyProfile').find({}).lean()).map((r) => String(r.u)), [stays.id]);
  });

  it('happens when a person deletes the account', async () => {
    const p = await person({ at: new Date() });
    await used(p, 1);
    const { finalizeAccountDeletion } = require('../../src/services/accountDeletion');
    await finalizeAccountDeletion(await model('User').findById(p._id), { notify: false, skipGuard: true });
    assert.equal((await model('User').findById(p._id).lean()).status, 'deleted');
    assert.deepEqual(await count(), none);
  });

  it('happens when an admin deletes a user, with every organization of the user', async () => {
    const p = await person({ at: new Date() });
    const second = await h.org(p._id, { personal: false });
    const colleague = await person({ own: false });
    await h.seat(second._id, colleague._id);
    await used(p, 1);
    await model('FeatureDaily').collection.insertOne({ d: '2026-12-01', o: second._id, u: colleague._id, f: 'editor', a: 'create', ok: 1 });
    const { adminDeleteUser } = require('../../src/controllers/adminController');
    const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await adminDeleteUser({ params: { userId: String(p.number) }, user: { userId: h.id(), email: 'boss@example.com' }, headers: {}, ip: '' }, res);
    assert.equal(res.body?.success, true, JSON.stringify(res.body));
    assert.deepEqual(await count(), none);
  });

  it('never stops a deletion when it fails', async () => {
    const p = await person({ at: new Date() });
    const { finalizeAccountDeletion } = require('../../src/services/accountDeletion');
    const purge = service('purge');
    const real = purge.purgeInsights;
    const error = console.error;
    console.error = () => {};
    purge.purgeInsights = async () => { throw new Error('away'); };
    try { await finalizeAccountDeletion(await model('User').findById(p._id), { notify: false, skipGuard: true }); } finally { purge.purgeInsights = real; console.error = error; }
    assert.equal((await model('User').findById(p._id).lean()).status, 'deleted');
  });
});

describe('the nightly sweep', () => {
  it('repeats a deletion that was missed', async () => {
    const [a, b, c] = [await person({ at: new Date() }), await person({ at: new Date() }), await person({ at: new Date() })];
    await used(a, 1); await used(b, 3); await used(c, 5);
    await model('User').collection.updateOne({ _id: a._id }, { $set: { status: 'deleted' } });
    await model('User').collection.deleteOne({ _id: b._id });
    // Another server wrote its counters after the deletion.
    const late = h.id();
    await model('FeatureDaily').collection.insertOne({ d: new Date().toISOString().slice(0, 10), o: null, u: late, f: 'editor', a: 'create', ok: 1 });
    assert.equal(await sweepDeleted(), 3);
    assert.deepEqual(await count(), { events: 3, features: 1, visitors: 2, accounts: 1 });
    assert.equal(await sweepDeleted(), 0);
  });
});
