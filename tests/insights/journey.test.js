/**
 * The steps of an account from our own records: set up, first value, habit,
 * limit, checkout, payment, still paying. And who is not an account.
 */
const h = require('./helpers');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { model, service, ago, person, profile, visitor, refresh, put, sub, vid } = h;

const journey = service('journeyService');
const payments = service('payments');
const same = (a, b, text) => assert.equal(a && +new Date(a), b && +new Date(b), text);

before(h.start, { timeout: 120000 });
after(h.db.disconnect);
beforeEach(async () => { await h.reset(); process.env.INSIGHTS_COUNT_TEST_PAYMENTS = ''; process.env.NODE_ENV = 'test'; });

describe('account and email', () => {
  it('takes the time of the account, and the same time for a confirmed email', async () => {
    const [yes, no] = [await person({ at: ago(5, 3) }), await person({ at: ago(5, 4), verified: false })];
    await refresh(yes, no);
    const [a, b] = [await profile(yes), await profile(no)];
    same(a.s4, yes.at); same(a.s5, yes.at); same(b.s4, no.at);
    assert.equal(b.s5, undefined);
    assert.deepEqual([a.k, a.pl, a.mo, a.o.map(String)], ['a', 'free', 0, [String(yes.org._id)]]);
  });

  it('does not count a member of somebody else, until they make an own organization', async () => {
    const owner = await person({ at: ago(20) });
    const guest = await person({ at: ago(10), own: false, joinedViaInvite: true });
    await h.seat(owner.org._id, guest._id);
    await refresh(owner, guest);
    assert.deepEqual([(await profile(guest)).k, (await profile(guest)).o], ['m', undefined]);
    const own = await h.org(guest._id, { at: ago(4) });
    await refresh(owner, guest);
    const a = await profile(guest);
    assert.equal(a.k, 'a');
    same(a.s4, own.createdAt, 'an invited person starts with the first own organization');
    same(a.s5, own.createdAt);
  });

  it('knows an invited person of older days by the log', async () => {
    const p = await person({ at: ago(20) });
    await model('Organization').collection.updateOne({ _id: p.org._id }, { $set: { createdAt: ago(3) } });
    await put('AuditLog', { userId: p._id, action: 'member.join', meta: { via: 'invite' }, createdAt: ago(20, 1), organizationId: h.id() });
    const later = await person({ at: ago(20) });
    await put('AuditLog', { userId: later._id, action: 'member.join', meta: { via: 'invite' }, createdAt: ago(9), organizationId: h.id() });
    await refresh(p, later);
    same((await profile(p)).s4, ago(3));
    same((await profile(later)).s4, later.at, 'joined another team much later: their own sign-up counts');
  });

  it('counts a second organization for the same account, and an organization once', async () => {
    const a = await person({ at: ago(9) });
    const b = await person({ at: ago(8) });
    await refresh(a, b);
    const second = await h.org(a._id, { at: ago(5), personal: false });
    await put('Sitemap', { organizationId: second._id, createdAt: ago(5, 1) });
    await refresh(a, b);
    same((await profile(a)).s6, ago(5, 1), 'work in the second organization is found too');
    // It moves to b. It stays where it was counted.
    await model('Organization').collection.updateOne({ _id: second._id }, { $set: { ownerId: b._id } });
    await refresh(a, b);
    assert.deepEqual([(await profile(a)).o.length, (await profile(b)).o.length], [2, 1]);
    await model('JourneyProfile').deleteOne({ u: a._id });
    await model('User').collection.updateOne({ _id: a._id }, { $set: { status: 'deleted' } });
    await refresh(a, b);
    assert.deepEqual([await profile(a), (await profile(b)).o.length], [null, 2], 'after a deletion the owner of today has it');
  });

  it('keeps only answers from our own lists', async () => {
    const p = await person({ onboarding: { businessType: 'marketing_agency', teamSize: '2_5', role: 'My name is Bob', referralSources: ['google_search', 'a@b.co'] } });
    await refresh(p);
    assert.deepEqual((await profile(p)).ob, { bt: 'marketing_agency', ts: '2_5', rs: ['google_search'] });
  });
});

describe('set up and first value', () => {
  const setup = [
    ['Site', (p) => ({ organizationId: p.org._id })],
    ['AiVisitSite', (p) => ({ organizationId: p.org._id, workspaceId: p.ws._id, host: 'example.com' })],
    ['Sitemap', (p) => ({ organizationId: p.org._id })],
    ['BrandConfig', (p) => ({ organizationId: p.org._id, scopeKey: String(h.id()) })],
    ['Avatar', (p) => ({ workspace: p.ws._id, name: 'Reader' })],
    ['BrandVoice', (p) => ({ workspace: p.ws._id, name: 'Our voice' })],
    ['Content', (p) => ({ workspaceId: p.ws._id, contentNumber: 1 })],
    ['KeywordResearchHistory', (p) => ({ workspaceId: p.ws._id, seedKeyword: 'seo' })],
  ];
  for (const [name, doc] of setup) {
    it(`counts ${name} as set up`, async () => {
      const p = await person({ at: ago(5) });
      await put(name, { ...doc(p), createdAt: ago(3) });
      await put(name, { ...doc(p), createdAt: ago(4, 2), contentNumber: 2, url: 'https://example.org', host: 'example.org', seedKeyword: 'ads', name: 'Second' });
      await refresh(p);
      same((await profile(p)).s6, ago(4, 2));
    });
  }

  it('does not count the voice that we make when the page is opened', async () => {
    const p = await person({ at: ago(5) });
    const voice = await put('BrandVoice', { workspace: p.ws._id, name: 'Default', createdAt: ago(5, 1) });
    await refresh(p);
    assert.equal((await profile(p)).s6, undefined);
    await model('BrandVoice').collection.updateOne({ _id: voice._id }, { $set: { chosenAt: ago(2) } });
    await refresh(p);
    same((await profile(p)).s6, ago(2), 'a person who chooses it has set it up');
  });

  const value = [
    ['editor', 'Content', (p) => ({ workspaceId: p.ws._id, contentNumber: 1, score: 61, analyzedAt: ago(3) })],
    ['keyword-research', 'KeywordResearchHistory', (p) => ({ workspaceId: p.ws._id, createdAt: ago(3), searchedAt: ago(1) })],
    ['topical-map', 'AiSearchClusterRun', (p) => ({ workspaceId: p.ws._id, status: 'done', finishedAt: ago(3) })],
    ['client-reports', 'ReportDesign', (p) => ({ workspaceId: p.ws._id, createdAt: ago(3) })],
    ['client-dashboards', 'ClientDashboard', (p) => ({ workspaceId: p.ws._id, createdAt: ago(3) })],
    ['ai-audits', 'VisibilityAudit', (p) => ({ organizationId: p.org._id, status: 'done', source: 'agency', finishedAt: ago(3) })],
    ['sitemap', 'Sitemap', (p) => ({ organizationId: p.org._id, crawlStatus: 'completed', crawlCompletedAt: ago(3), createdAt: ago(4) })],
  ];
  for (const [feature, name, doc] of value) {
    it(`finds the first value in ${feature}`, async () => {
      const p = await person({ at: ago(5) });
      await put(name, doc(p));
      await refresh(p);
      const a = await profile(p);
      same(a.s7, ago(3)); assert.equal(a.ff, feature);
    });
  }

  it('finds the first scan of a tracker through its workspace', async () => {
    const p = await person({ at: ago(5) });
    const t = await put('AiTracker', { workspaceId: p.ws._id });
    await put('AiTrackerScan', { trackerId: t._id, status: 'failed', completedAt: ago(4) });
    await put('AiTrackerScan', { trackerId: t._id, status: 'ready', completedAt: ago(3) });
    await refresh(p);
    same((await profile(p)).s7, ago(3)); assert.equal((await profile(p)).ff, 'ai-tracker');
  });

  it('does not take something unfinished or made by a visitor for a first value', async () => {
    const p = await person({ at: ago(5) });
    await put('Content', { workspaceId: p.ws._id, contentNumber: 1, score: 0, createdAt: ago(4) });
    await put('AiSearchClusterRun', { workspaceId: p.ws._id, status: 'failed', finishedAt: ago(3) });
    await put('VisibilityAudit', { organizationId: p.org._id, status: 'done', source: 'form', finishedAt: ago(3) });
    await put('ReportSnapshot', { workspaceId: p.ws._id, createdAt: ago(3) });
    await refresh(p);
    assert.deepEqual([(await profile(p)).s7, (await profile(p)).ff], [undefined, undefined]);
  });

  it('keeps the first crawl when the sitemap is crawled again', async () => {
    const p = await person({ at: ago(9) });
    const s = await put('Sitemap', { organizationId: p.org._id, crawlStatus: 'completed', crawlCompletedAt: ago(8) });
    await refresh(p);
    await model('Sitemap').collection.updateOne({ _id: s._id }, { $set: { crawlCompletedAt: ago(1) } });
    await refresh(p);
    same((await profile(p)).s7, ago(8));
  });
});

describe('active on 3 days', () => {
  it('takes the third different day, whoever of the organization did it', async () => {
    const p = await person({ at: ago(20, 5) });
    const member = await person({ own: false });
    await h.seat(p.org._id, member._id);
    await put('Content', { workspaceId: p.ws._id, contentNumber: 1, createdAt: ago(20, 6) });
    await put('Content', { workspaceId: p.ws._id, contentNumber: 2, createdAt: ago(20, 9) });
    await put('CreditTransaction', { organizationId: p.org._id, userId: member._id, type: 'deduction', createdAt: ago(18, 2) });
    await refresh(p);
    assert.equal((await profile(p)).s8, undefined, 'two days');
    await model('FeatureDaily').collection.insertOne({ d: ago(12).toISOString().slice(0, 10), o: p.org._id, u: member._id, f: 'images', a: 'upload', ok: 1, ft: ago(12, 7) });
    await refresh(p);
    same((await profile(p)).s8, ago(12, 7));
  });

  it('counts neither credits given by us, looking at a page, nor a day after the second week', async () => {
    const p = await person({ at: ago(20, 5) });
    const day = (n) => ago(n).toISOString().slice(0, 10);
    await put('Content', { workspaceId: p.ws._id, contentNumber: 1, createdAt: ago(20, 6) });
    await put('Content', { workspaceId: p.ws._id, contentNumber: 2, createdAt: ago(19) });
    await put('CreditTransaction', { organizationId: p.org._id, userId: p._id, type: 'grant', createdAt: ago(18) });
    await put('CreditTransaction', { organizationId: p.org._id, userId: null, type: 'deduction', createdAt: ago(17) });
    await model('FeatureDaily').collection.insertMany([
      { d: day(16), o: p.org._id, u: p._id, f: 'editor', a: '*', ok: 1, ft: ago(16) },
      { d: day(15), o: p.org._id, u: p._id, f: 'editor', a: 'create', err: 1, ft: ago(15) },
      { d: day(6), o: p.org._id, u: p._id, f: 'editor', a: 'create', ok: 1, ft: ago(6) },
    ]);
    await refresh(p);
    assert.equal((await profile(p)).s8, undefined);
    await model('FeatureDaily').collection.insertOne({ d: day(7), o: p.org._id, u: p._id, f: 'editor', a: 'create', ok: 1, ft: ago(7, 1) });
    await refresh(p);
    same((await profile(p)).s8, ago(7, 1), 'day 13 after the day of the account is the last one');
  });

  it('knows the past from the daily activity we already kept', async () => {
    const p = await person({ at: ago(60, 5) });
    for (const n of [60, 59, 50]) await put('UserActivityRollup', { day: ago(n), userId: p._id, organizationId: p.org._id });
    await refresh(p);
    assert.equal((await profile(p)).s8.toISOString().slice(0, 10), ago(50).toISOString().slice(0, 10));
  });
});

describe('limit and checkout', () => {
  it('takes the older events too, but not our own support or the billing page', async () => {
    const p = await person({ at: ago(20) });
    const event = (n, name, payload, more) => put('ObservationEvent', { event: name, payload, organizationId: p.org._id, userId: p._id, impersonatedBy: null, createdAt: ago(n), ...more });
    await event(19, 'quota_denied', {}, { impersonatedBy: h.id() });
    await event(18, 'upgrade_clicked', { surface: 'profile-menu' });
    await event(17, 'upgrade_clicked', { surface: 'billing-plans' });
    await event(16, 'upgrade_clicked', {});
    await refresh(p);
    assert.equal((await profile(p)).s9, undefined);
    await event(9, 'upgrade_clicked', { surface: 'editor-limit' });
    await event(8, 'quota_denied', {});
    await refresh(p);
    same((await profile(p)).s9, ago(9));
  });

  it('takes a limit that a screen showed, when the server refused nothing', async () => {
    const p = await person({ at: ago(20) });
    await put('ObservationEvent', { event: 'limit_shown', payload: { surface: 'new-article' }, organizationId: p.org._id, userId: p._id, impersonatedBy: h.id(), createdAt: ago(12) });
    await refresh(p);
    assert.equal((await profile(p)).s9, undefined);
    await put('ObservationEvent', { event: 'limit_shown', payload: { surface: 'new-article' }, organizationId: p.org._id, userId: p._id, impersonatedBy: null, createdAt: ago(9) });
    await refresh(p);
    same((await profile(p)).s9, ago(9));
  });

  it('counts a real checkout only', async () => {
    const p = await person({ at: ago(20) });
    const log = (n, meta, more) => put('AuditLog', { action: 'billing.checkout_started', organizationId: p.org._id, meta, impersonatedBy: null, createdAt: ago(n), ...more });
    await log(19, { live: false, priceId: 'price_live' });
    await log(18, { live: true }, { impersonatedBy: h.id() });
    await log(17, { priceId: 'price_test' });
    await put('StripePriceCatalog', { mode: 'live', prices: { 'standard-monthly': { priceId: 'price_live' } }, retired: { price_old: {} } });
    await refresh(p);
    assert.equal((await profile(p)).s11, undefined);
    await log(6, { live: true });
    await refresh(p);
    same((await profile(p)).s11, ago(6));
    await log(9, { priceId: 'price_old' });
    await refresh(p);
    same((await profile(p)).s11, ago(6), 'a step that was found is not looked up again');
  });

  it('knows an old checkout by its live price', async () => {
    const p = await person({ at: ago(20) });
    await put('StripePriceCatalog', { mode: 'live', prices: {}, retired: { price_old: {} } });
    await put('AuditLog', { action: 'billing.checkout_started', organizationId: p.org._id, meta: { priceId: 'price_old' }, impersonatedBy: null, createdAt: ago(9) });
    await refresh(p);
    same((await profile(p)).s11, ago(9));
  });
});

describe('payment', () => {
  const paid = async (more, at = ago(60)) => {
    const p = await person({ at });
    await sub(p.org._id, { currentPeriodEnd: ago(-10), currentPeriodStart: ago(20), ...more });
    await refresh(p);
    return profile(p);
  };

  it('takes the first real payment for a plan', async () => {
    const a = await paid({ payments: [
      [ago(50), 0], [ago(49), 1900, { billingReason: 'manual' }], [ago(48), 2900, { status: 'failed' }], [ago(40), 2900, { status: 'refunded' }], [ago(10), 2900, { billingReason: 'subscription_cycle' }],
    ] });
    same(a.s12, ago(40)); same(a.s13, ago(10));
    assert.deepEqual([a.en, a.pl], [undefined, 'standard']);
  });

  it('does not count a payment with a test key, except in a test that asks for it', async () => {
    assert.deepEqual([(await paid({ livemode: false, payments: [[ago(40), 2900]] })).s12], [undefined]);
    process.env.INSIGHTS_COUNT_TEST_PAYMENTS = 'on';
    assert.ok((await paid({ livemode: false, payments: [[ago(40), 2900]] })).s12);
    process.env.NODE_ENV = 'production';
    assert.equal((await paid({ livemode: false, payments: [[ago(40), 2900]] })).s12, undefined, 'never in production');
  });

  it('does not count a subscription that never started', async () => {
    assert.equal((await paid({ status: 'incomplete_expired', payments: [[ago(40), 2900]] })).s12, undefined);
  });

  it('keeps a trial apart from a payment, and remembers its end', async () => {
    const a = await paid({ status: 'trialing', trialEndsAt: ago(-3), payments: [[ago(4), 0]] }, ago(5));
    assert.equal(a.s12, undefined); same(a.te, ago(-3));
    const b = await paid({ status: 'canceled', trialEndsAt: ago(-3), canceledAt: ago(1) }, ago(5));
    same(b.te, ago(1), 'a trial that was stopped ended then');
  });

  it('is not kept when paying ended within 30 days', async () => {
    const a = await paid({ status: 'canceled', canceledAt: ago(20), payments: [[ago(40), 2900]] });
    same(a.en, ago(20)); assert.equal(a.s13, undefined);
    const b = await paid({ status: 'canceled', canceledAt: ago(5), payments: [[ago(40), 2900]] });
    same(b.en, ago(5)); same(b.s13, ago(10));
  });

  it('is not at an end while somebody who canceled still has the plan', async () => {
    const a = await paid({ cancelAtPeriodEnd: true, canceledAt: ago(20), currentPeriodEnd: ago(-5), payments: [[ago(40), 2900]] });
    assert.equal(a.en, undefined); same(a.s13, ago(10));
  });

  it('counts a card that is tried again as paying, and an unpaid one as ended', async () => {
    const a = await paid({ status: 'past_due', pastDueSince: ago(1), payments: [[ago(40), 2900]] });
    assert.equal(a.en, undefined);
    const b = await paid({ status: 'unpaid', pastDueSince: ago(15), payments: [[ago(40), 2900]] });
    same(b.en, ago(15)); assert.equal(b.s13, undefined);
  });

  it('knows the end when the subscription is gone', async () => {
    const p = await person({ at: ago(60) });
    const s = await sub(p.org._id, { payments: [[ago(5), 2900]] });
    await refresh(p);
    await model('Subscription').deleteOne({ _id: s._id });
    await refresh(p);
    const en = (await profile(p)).en;
    assert.ok(Date.now() - en < 60000);
    await refresh(p);
    same((await profile(p)).en, en, 'and does not move it');
  });

  it('adds the money of all organizations, and ends when the last one ends', async () => {
    const p = await person({ at: ago(60) });
    const second = await h.org(p._id, { at: ago(50), personal: false });
    await sub(p.org._id, { status: 'canceled', canceledAt: ago(3), payments: [[ago(45), 2900]] });
    await sub(second._id, { planId: 'agency-monthly', currentPeriodEnd: ago(-9), payments: [[ago(40), 29900]] });
    await refresh(p);
    const a = await profile(p);
    same(a.s12, ago(45));
    assert.deepEqual([a.en, a.pl, a.mo], [undefined, 'agency', 299]);
  });

  it('has simple rules for the end of paying', () => {
    const now = ago(0);
    const end = (s) => payments.endOfPaying(s, now);
    assert.equal(end({ status: 'active' }), null);
    same(end({ status: 'active', cancelAtPeriodEnd: true, currentPeriodEnd: ago(2) }), ago(2));
    same(end({ status: 'canceled', cancelAtPeriodEnd: true, canceledAt: ago(20), currentPeriodEnd: ago(2) }), ago(2), 'paid until the end of the period');
    same(end({ status: 'canceled', canceledAt: ago(20), currentPeriodEnd: ago(-2) }), ago(20));
  });
});

describe('staff, clients and jobs', () => {
  it('marks staff in both directions, with their browsers', async () => {
    const p = await person({ at: ago(1) });
    await refresh(p);
    await put('JourneyProfile', { k: 'v', v: vid(1), u: p._id, s1: ago(2), s4: p.at });
    await put('JourneyProfile', { k: 'v', v: vid(2), u: p._id, s1: ago(0), s4: p.at, x: 'returning' });
    const reset = () => { service('personInfo')._reset(); require('../../src/services/analyticsExclusions')._resetCache(); };
    process.env.ADMIN_EMAILS = p.email; reset();
    try { await refresh(p); } finally { process.env.ADMIN_EMAILS = 'boss@example.com'; }
    assert.deepEqual([(await profile(p)).x, (await visitor(vid(1))).x, (await visitor(vid(2))).x], ['staff', 'staff', 'staff']);
    reset();
    await refresh(p);
    assert.deepEqual([(await profile(p)).x, (await visitor(vid(1))).x, (await visitor(vid(2))).x], [undefined, undefined, 'returning']);
  });

  it('copies the first payment to the visitor', async () => {
    const p = await person({ at: ago(5) });
    await refresh(p);
    await put('JourneyProfile', { k: 'v', v: vid(1), u: p._id, s1: ago(6), s4: p.at });
    await sub(p.org._id, { payments: [[ago(1), 2900]] });
    await refresh(p);
    same((await visitor(vid(1))).s12, ago(1));
  });

  it('gives the same rows when a job runs twice, or two run at once', async () => {
    const people = [];
    for (let i = 0; i < 7; i++) {
      const p = await person({ at: ago(40 - i, i) });
      await put('Content', { workspaceId: p.ws._id, contentNumber: i, createdAt: ago(39 - i), analyzedAt: ago(38 - i), score: 50 });
      if (i % 2) await sub(p.org._id, { payments: [[ago(35), 2900]] });
      people.push(p);
    }
    await person({ own: false });
    const all = async () => (await model('JourneyProfile').find({}).sort({ u: 1 }).lean()).map(({ _id, ...r }) => r);
    assert.equal(await journey.fillMissing(), 8, 'everybody the first time');
    const first = await all();
    assert.equal(first.length, 8);
    assert.equal(await journey.fillMissing(), 0, 'nobody the second time');
    await Promise.all([journey.refreshAll(), journey.refreshAll(), journey.refreshRecent()]);
    assert.deepEqual(await all(), first);
    await model('JourneyProfile').deleteMany({});
    await Promise.all([journey.fillMissing(), journey.fillMissing()]);
    assert.deepEqual(await all(), first, 'two servers on the first start');
  });

  it('refreshes every hour who is young, active or has a changed subscription', async () => {
    const young = await person({ at: ago(3) });
    const old = await person({ at: ago(200) });
    const active = await person({ at: ago(200) });
    const payer = await person({ at: ago(200) });
    await model('FeatureDaily').collection.insertOne({ d: ago(0).toISOString().slice(0, 10), o: active.org._id, u: active._id, f: 'editor', a: 'create', ok: 1, ft: new Date() });
    await sub(payer.org._id);
    await journey.refreshRecent();
    const has = async (p) => Boolean(await profile(p));
    assert.deepEqual([await has(young), await has(old), await has(active), await has(payer)], [true, false, true, true]);
  });

  it('runs one job at a time and says nothing when the database is away', async () => {
    const jobs = service('jobs');
    const log = console.log;
    const said = [];
    console.log = (m) => said.push(m);
    try {
      await person({ at: ago(2) });
      const done = await Promise.all([jobs.first(), jobs.hourly(), jobs.nightly()]);
      assert.deepEqual(done, [true, false, false]);
      assert.equal(await jobs.nightly(), true);
    } finally { console.log = log; }
    assert.equal(said.length, 2);
    assert.equal(await model('JourneyProfile').countDocuments({ k: 'a' }), 1);
  });
});
