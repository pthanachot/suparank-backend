/**
 * The totals of a day (UsageDaily) from the raw rows, and that they come out
 * right again after a repeat, a pause or a late change.
 */
const h = require('./helpers');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { model, service, vid, ago, put } = h;

const rollup = service('rollupService');
const day = (n) => ago(n).toISOString().slice(0, 10);

const raw = (rows) => model('UsageEvent').collection.insertMany(rows.map((r) => ({ n: '', g: 'anon', w: 'd', s: 's', p: '/pricing', t: ago(0, 1), ...r })));
const daily = async (match = {}) => (await model('UsageDaily').find(match).sort({ d: 1, k: 1, p: 1, n: 1, g: 1, w: 1 }).lean()).map(({ _id, ...r }) => r);

before(h.start, { timeout: 120000 });
after(h.db.disconnect);
beforeEach(h.reset);

describe('the totals of a day', () => {
  it('match a day counted by hand', async () => {
    const button = 'Start free trial|main|link';
    await raw([
      // Visitor 1 opens the page twice, clicks twice in the first view, once in the second.
      { k: 'pv', v: vid(1), i: 1 }, { k: 'pv', v: vid(1), i: 2 },
      { k: 'ck', v: vid(1), i: 1, n: button, q: 1 }, { k: 'ck', v: vid(1), i: 1, n: button, q: 2 }, { k: 'ck', v: vid(1), i: 2, n: button },
      // The page was hidden and shown again: two ends of one view.
      { k: 'pe', v: vid(1), i: 1, x: 10, y: 40 }, { k: 'pe', v: vid(1), i: 1, x: 5, y: 90 }, { k: 'pe', v: vid(1), i: 2, x: 7, y: 20 },
      // Visitor 2 on a phone, visitor 3 signed in.
      { k: 'pv', v: vid(2), i: 3, w: 'm' }, { k: 'pv', v: vid(3), i: 4, g: 'free' }, { k: 'ck', v: vid(3), i: 4, g: 'free', n: button, q: 1 },
      { k: 'rg', v: vid(3), i: 4, g: 'free', n: button }, { k: 'ev', v: vid(2), i: 3, w: 'm', n: 'signup_click' },
      { k: 'fd', v: vid(2), i: 3, w: 'm', n: '@newsletter-footer|Email address' },
      { k: 'pv', v: vid(1), i: 5, t: ago(1, 23) },
    ]);
    await rollup.rollDay(day(0));
    const d = day(0);
    assert.deepEqual(await daily(), [
      { d, k: 'ck', p: '/pricing', n: button, g: 'anon', w: 'd', c: 3, pp: 1, vw: 2, q: 2, dd: 1 },
      { d, k: 'ck', p: '/pricing', n: button, g: 'free', w: 'd', c: 1, pp: 1, vw: 1, q: 1, dd: 0 },
      { d, k: 'ev', p: '/pricing', n: 'signup_click', g: 'anon', w: 'm', c: 1, pp: 1 },
      { d, k: 'fd', p: '/pricing', n: '@newsletter-footer|Email address', g: 'anon', w: 'm', c: 1, pp: 1 },
      { d, k: 'pv', p: '/pricing', n: '', g: 'anon', w: 'd', c: 2, pp: 1, sa: 22, ss: 110, sn: 2, cl: 3 },
      { d, k: 'pv', p: '/pricing', n: '', g: 'anon', w: 'm', c: 1, pp: 1 },
      { d, k: 'pv', p: '/pricing', n: '', g: 'free', w: 'd', c: 1, pp: 1, cl: 1 },
      { d, k: 'rg', p: '/pricing', n: button, g: 'free', w: 'd', c: 1, pp: 1 },
    ]);
    assert.ok(!JSON.stringify(await daily()).includes('visitor-'), 'no person in the totals');
  });

  it('count a visitor once, also when they sign in or change the size of the window on the same day', async () => {
    const button = 'Yearly|main|switch';
    await raw([
      { k: 'pv', v: vid(1), i: 1 }, { k: 'ck', v: vid(1), i: 1, n: button },
      { k: 'pv', v: vid(1), i: 2, g: 'free' }, { k: 'pv', v: vid(1), i: 3, g: 'free' }, { k: 'pv', v: vid(1), i: 4, g: 'free', w: 'm' },
      { k: 'ck', v: vid(1), i: 2, g: 'free', n: button, q: 2 },
      { k: 'pv', v: vid(1), i: 5, g: 'free', p: '/' }, // another page: one there too
      { k: 'pv', v: vid(2), i: 6 }, { k: 'pv', v: vid(2), i: 7, t: ago(1, 1) }, // another day: one there too
    ]);
    for (let i = 0; i < 2; i++) { // counted again, the visitor stays in the same row
      await rollup.rollRecent();
      assert.deepEqual((await daily({ p: '/pricing' })).map((r) => [r.d, r.k, r.g, r.w, r.c, r.pp]), [
        [day(1), 'pv', 'anon', 'd', 1, 1],
        [day(0), 'ck', 'anon', 'd', 1, 0], [day(0), 'ck', 'free', 'd', 1, 1],
        [day(0), 'pv', 'anon', 'd', 2, 1], [day(0), 'pv', 'free', 'd', 2, 0], [day(0), 'pv', 'free', 'm', 1, 1],
      ]);
      assert.deepEqual((await daily({ p: '/' })).map((r) => [r.c, r.pp]), [[1, 1]]);
    }
  });

  it('come out the same when counted again, and follow a change', async () => {
    await raw([{ k: 'pv', v: vid(1), i: 1 }, { k: 'pv', v: vid(2), i: 2, w: 'm' }]);
    await rollup.rollDay(day(0));
    const first = await model('UsageDaily').find({}).lean();
    await Promise.all([rollup.rollDay(day(0)), rollup.rollDay(day(0))]);
    assert.deepEqual(await model('UsageDaily').find({}).lean(), first);
    // Visitor 2 turns out to be staff.
    await put('JourneyProfile', { k: 'v', v: vid(2), x: 'staff', ex: ago(-30) });
    await rollup.rollDay(day(0));
    assert.deepEqual((await daily()).map((r) => [r.w, r.c]), [['d', 1]]);
  });

  it('forget the time and the clicks of somebody who turns out to be staff', async () => {
    await raw([{ k: 'pv', v: vid(1), i: 1 }, { k: 'pv', v: vid(2), i: 2 }, { k: 'pe', v: vid(2), i: 2, x: 900, y: 100 }, { k: 'ck', v: vid(2), i: 2, n: 'Save|main|button' }]);
    await rollup.rollDay(day(0));
    assert.deepEqual((await daily({ k: 'pv' })).map(({ c, sa, sn, cl }) => [c, sa, sn, cl]), [[2, 900, 1, 1]]);
    await put('JourneyProfile', { k: 'v', v: vid(2), x: 'staff', ex: ago(-30) });
    await rollup.rollDay(day(0));
    assert.deepEqual((await daily()).map(({ k, c, sa, ss, sn, cl }) => [k, c, sa, ss, sn, cl]), [['pv', 1, undefined, undefined, undefined, undefined]]);
  });

  it('put the clicks of a page on its row of views, also when the page was opened the day before', async () => {
    await raw([{ k: 'pv', v: vid(1), i: 1, t: ago(1, 23.9) }, { k: 'ck', v: vid(1), i: 1, n: 'Save|main|button' }, { k: 'ck', v: vid(1), i: 1, n: 'Cancel|dialog|button' }]);
    await rollup.rollRecent();
    assert.deepEqual((await daily({ k: 'pv' })).map((r) => [r.d, r.c, r.pp, r.cl]), [[day(1), 1, 1, undefined], [day(0), 0, 0, 2]]);
  });

  it('keep the time of a page that was opened before midnight', async () => {
    await raw([{ k: 'pv', v: vid(1), i: 1, t: ago(1, 23.9) }, { k: 'pe', v: vid(1), i: 1, x: 60, y: 50 }]);
    await rollup.rollRecent();
    assert.deepEqual((await daily()).map((r) => [r.d, r.c, r.sa]), [[day(1), 1, undefined], [day(0), 0, 60]]);
  });

  it('hold at most 500 names per page, the rest in one row', async () => {
    const rows = [];
    for (let i = 0; i < 520; i++) for (let j = 0; j < (i < 500 ? 2 : 1); j++) rows.push({ k: 'ck', v: vid(j), i: 1, n: `Name ${i}|main|button` });
    await raw(rows);
    await rollup.rollDay(day(0));
    const all = await daily({ k: 'ck' });
    assert.equal(all.length, 501);
    assert.equal(all.find((r) => r.n === '(other)').c, 20);
    assert.equal(all.reduce((n, r) => n + r.c, 0), 1020, 'nothing is lost');
  });
});

describe('a flood of made-up pages and names', () => {
  const row = (p, n, c, more) => ({ k: n ? 'ck' : 'pv', p, n, g: 'anon', w: 'd', c, pp: 1, ...more });
  const sum = (rows) => rows.reduce((n, r) => n + r.c, 0);

  it('cannot fill the totals: at most 400 pages a day, the ones with most events', () => {
    const real = [row('/pricing', '', 50), row('/pricing', 'Buy|main|button', 30), row('/', '', 40)];
    const made = Array.from({ length: 3000 }, (_, i) => row(`/made-up-${i}`, '', 1));
    const out = rollup.withFewNames([...made, ...real]);
    assert.equal(new Set(out.map((r) => r.p)).size, rollup.MAX_PAGES + 1);
    assert.deepEqual(out.filter((r) => r.p === '/pricing').map((r) => r.c), [50, 30]);
    assert.equal(sum(out), sum([...made, ...real]), 'nothing is lost');
    assert.equal(out.filter((r) => r.p === '/(other)').length, 1);
  });

  it('at most 10,000 names a day over all pages', () => {
    const real = row('/pricing', 'Buy|main|button', 30);
    const made = [];
    for (let p = 0; p < 40; p++) for (let i = 0; i < 400; i++) made.push(row(`/page-${p}`, `Made up ${i}|main|button`, 1));
    const out = rollup.withFewNames([...made, real]);
    const names = out.filter((r) => r.n && r.n !== rollup.OTHER);
    assert.equal(names.length, rollup.MAX_NAMES_A_DAY);
    assert.ok(names.includes(real) || names.some((r) => r.n === real.n && r.c === 30));
    assert.equal(sum(out), sum([...made, real]));
  });

  it('puts the time on a page that was left out into the same row', async () => {
    const rows = [];
    for (let i = 0; i < rollup.MAX_PAGES; i++) for (const n of [1, 2]) rows.push({ k: 'pv', v: vid(n), i: n, p: `/real-${i}` });
    rows.push({ k: 'pv', v: vid(1), i: 9, p: '/made-up' }, { k: 'pe', v: vid(1), i: 9, p: '/made-up', x: 12, y: 30 });
    rows.push({ k: 'pv', v: vid(1), i: 8, p: '/made-up-too' }, { k: 'pe', v: vid(1), i: 8, p: '/made-up-too', x: 3, y: 10 });
    await raw(rows);
    await rollup.rollDay(day(0));
    const all = await daily();
    assert.equal(all.length, rollup.MAX_PAGES + 1);
    const { c, sa, ss, sn } = all.find((r) => r.p === '/(other)');
    assert.deepEqual([c, sa, ss, sn], [2, 15, 40, 2]);
  });
});

describe('days that were missed', () => {
  it('are made up as far back as the last run that ended well', async () => {
    await raw([1, 2, 3, 4, 5].map((n) => ({ k: 'pv', v: vid(1), i: n, t: ago(n, 5) })));
    await rollup.rollRecent(ago(4, 12));
    assert.deepEqual((await daily()).map((r) => r.d), [day(5), day(4)]);
    await rollup.rollRecent();
    assert.deepEqual((await daily()).map((r) => r.d), [day(5), day(4), day(3), day(2), day(1)]);
    assert.ok(Date.now() - await rollup.rolledUpTo() < 60000);
  });

  it('are all days with raw rows on the first run', async () => {
    await raw([{ k: 'pv', v: vid(1), i: 1, t: ago(40, 1) }, { k: 'pv', v: vid(1), i: 2 }]);
    await rollup.rollRecent();
    assert.deepEqual((await daily()).map((r) => r.d), [day(40), day(0)]);
  });

  it('do not touch old days whose raw rows are gone', async () => {
    await put('UsageDaily', { d: day(60), k: 'pv', p: '/', n: '', g: 'anon', w: 'd', c: 9, pp: 9 });
    await model('Counter').collection.insertOne({ _id: 'insights:rolled-up-to', seq: +ago(70) });
    await raw([{ k: 'pv', v: vid(1), i: 1, t: ago(44, 1) }, { k: 'pv', v: vid(1), i: 1, t: ago(45, 1) }]);
    await rollup.rollRecent();
    assert.deepEqual((await daily()).map((r) => [r.d, r.c]), [[day(60), 9], [day(44), 1]], 'day 45 may be half gone already');
  });
});

describe('the shutdown', () => {
  const [jobs, buffer, counters] = [service('jobs'), service('usageBuffer'), service('featureCounters')];
  const batch = (n, u, p) => ({ v: vid(n), s: 'visit-000001', w: 'd', u: u ? u.id : null, o: null, at: Date.now(), e: [{ k: 'pv', t: Date.now(), p, i: n }] });
  const rows = async () => (await model('FeatureDaily').find({}).sort({ a: 1 }).lean()).map((r) => [r.f, r.a, r.ok]);

  it('writes page views and counters, also those that the page views add, and what comes in later', async () => {
    const u = await h.person();
    buffer.push(batch(1, u, '/workspace/[n]/keyword-research'));
    counters.add(u.id, String(u.org._id), 'keyword-research', 'search', 'ok', 100);
    await jobs.stop();
    assert.equal(await model('UsageEvent').countDocuments({}), 1);
    assert.deepEqual(await rows(), [['keyword-research', '*', 1], ['keyword-research', 'search', 1]]);
    // A request that was still running when the first write began.
    buffer.push(batch(2, null, '/'));
    counters.add(u.id, String(u.org._id), 'keyword-research', 'search', 'ok', 100);
    await jobs.stop();
    assert.equal(await model('UsageEvent').countDocuments({}), 2);
    assert.deepEqual(await rows(), [['keyword-research', '*', 1], ['keyword-research', 'search', 2]]);
  });

  it('does not wait for the page views before it writes the counters, and not for ever', async () => {
    const u = await h.person();
    const { collection } = model('UsageEvent');
    const { insertMany } = collection;
    let answer;
    collection.insertMany = () => new Promise((resolve) => { answer = resolve; });
    try {
      buffer.push(batch(1, null, '/'));
      counters.add(u.id, String(u.org._id), 'editor', 'create', 'ok', 100);
      const started = performance.now();
      await jobs.stop({ timeoutMs: 400 });
      assert.ok(performance.now() - started < 2000);
      assert.deepEqual(await rows(), [['editor', 'create', 1]]);
    } finally {
      collection.insertMany = insertMany;
      answer();
      await buffer.drain();
    }
  });
});
