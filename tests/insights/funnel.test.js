/**
 * How the funnel counts: one small story counted by hand, and the rules of the
 * contract against a slow and simple version of themselves.
 */
const h = require('./helpers');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { model, service, ago, vid, person, DAY } = h;

const funnel = service('funnel');
const { readRange, pointsOf, MAX_DAYS } = service('range');
const sources = service('sources');
const NONE = { channel: null, device: null, plan: null, tool: null };
const ask = (more = {}) => ({ ...readRange({ days: 60 }), filters: { ...NONE, ...more } });
const plus = (date, days) => new Date(+date + days * DAY);

/** An account row: s4 some days ago, then the days after it on which each step came. */
let serial = 0;
async function account(at, steps = {}, more = {}) {
  const s4 = ago(at);
  const doc = { k: 'a', u: h.id(), o: [h.id()], s4, s5: s4, pl: 'free', mo: 0, ...more };
  for (const [s, days] of Object.entries(steps)) doc[s] = plus(s4, days);
  if (doc.s5 === null) delete doc.s5;
  await model('JourneyProfile').collection.insertOne(doc);
  return doc;
}
const visit = (at, steps = {}, more = {}) => {
  const doc = { k: 'v', v: vid(serial += 1), s1: ago(at), ex: ago(-300), dv: 'd', ...more };
  for (const [s, days] of Object.entries(steps)) doc[s] = plus(doc.s1, days);
  return model('JourneyProfile').collection.insertOne(doc);
};
const step = (block, id) => block.steps.find((s) => s.id === id);
const table = (block, ...fields) => Object.fromEntries(block.steps.filter((s) => !s.optional).map((s) => [s.id, fields.map((f) => s[f])]));

/** Eight accounts. The numbers below were counted by hand from these lines. */
async function story() {
  const all = { s6: 1, s7: 2, s8: 5, s11: 10, s12: 10 };
  await account(50, { ...all, s13: 40 }, { ch: 'search', ff: 'editor', pl: 'standard', mo: 29 }); // went all the way
  await account(50); // confirmed the email and left
  await account(2); // came two days ago: still has time
  await account(30, { s7: 1 }, { ch: 'search', ff: 'sitemap' }); // first value without a set-up, no habit
  await account(12, { s6: 1, s7: 1, s8: 3, s11: 3 }, { te: ago(-1), s9: ago(9), s10: ago(9) }); // in a trial
  await account(40, { ...all, s11: 20, s12: 20 }, { en: ago(10), ch: 'ads' }); // paid and stopped after 10 days
  await account(40, { ...all, s11: 20, s12: 20 }, { ch: 'ads', pl: 'agency', mo: 299 }); // paid 20 days ago
  await account(10, {}, { s5: null }); // never confirmed the email
  await account(70, { s6: 1 }); // the period before
  await account(5, {}, { x: 'staff' });
  await model('JourneyProfile').collection.insertOne({ k: 'm', u: h.id(), s4: ago(5) });
}

before(h.start, { timeout: 120000 });
after(h.db.disconnect);
beforeEach(h.reset);

describe('the story', () => {
  it('has the numbers counted by hand', async () => {
    await story();
    const { accounts, notes } = await funnel.funnel(ask());
    assert.equal(accounts.total, 8);
    assert.deepEqual(table(accounts, 'count', 'running', 'lost', 'direct', 'previousCount'), {
      account: [8, 0, 0, 8, 1], verified: [7, 0, 1, 7, 1], setup: [5, 1, 1, 4, 1], value: [5, 0, 0, 5, 0], habit: [4, 0, 1, 4, 0],
      checkout: [4, 0, 0, 4, 0], paid: [3, 1, 0, 3, 0], kept: [1, 1, 1, 1, 0],
    });
    assert.deepEqual(table(accounts, 'medianHours').setup, [24]);
    assert.deepEqual(step(accounts, 'setup').inTime, { now: { share: null, of: 6 }, before: { share: null, of: 1 } });
    assert.deepEqual([step(accounts, 'limit').count, step(accounts, 'plans').count, step(accounts, 'limit').medianHours], [1, 1, 72]);
    assert.deepEqual(notes, { codesRequested: 0, inTrial: 1, members: 1, excluded: { returning: 0, device: 0, staff: 1, client: 0 } });
  });

  it('gives no share under 20 people and never points at a loss there', async () => {
    await story();
    const { accounts } = await funnel.funnel(ask());
    for (const s of accounts.steps) assert.deepEqual([s.shareOfPrevious, s.shareOfAll, s.biggestLoss], [null, null, false], s.id);
  });

  it('gives shares and one biggest loss from 20 people on', async () => {
    for (let i = 0; i < 20; i++) await account(50, i < 15 ? { s6: 1, ...(i < 5 ? { s7: 2 } : {}) } : {});
    const { accounts } = await funnel.funnel(ask());
    assert.deepEqual([step(accounts, 'setup').shareOfPrevious, step(accounts, 'setup').shareOfAll], [0.75, 0.75]);
    assert.deepEqual(accounts.steps.filter((s) => s.biggestLoss).map((s) => s.id), ['setup'], 'the step before "value" has 15 people only');
    assert.deepEqual(step(accounts, 'setup').inTime.now, { share: 0.75, of: 20 });
  });

  it('breaks down by channel, by feature and by an answer with several values', async () => {
    await story();
    await visit(9, { s2: 0, s4: 1 }, { ch: 'search', u: h.id() });
    await visit(9, {}, { ch: 'search' });
    await visit(9, {}, { ch: 'ai' });
    const rows = (await funnel.breakdown({ ...ask(), by: 'channel' })).rows;
    assert.deepEqual(rows.map((r) => [r.key, r.label, r.visitors, r.visitorsSignedUp, r.counts.account, r.counts.paid]), [
      ['search', 'Search', 2, 1, 2, 1], ['ads', 'Ads', 0, 0, 2, 2], ['ai', 'AI assistant', 1, 0, 0, 0], [null, 'Not known', null, null, 4, 0],
    ]);
    const byFeature = (await funnel.breakdown({ ...ask(), by: 'feature' })).rows;
    assert.deepEqual(byFeature.map((r) => [r.label, r.visitors, r.counts.account]).sort(), [['Content editor', null, 1], ['None yet', null, 6], ['Sitemap crawler', null, 1]].sort());
    await account(3, {}, { ob: { bt: 'marketing_agency', rs: ['youtube', 'google_search'] } });
    const referral = (await funnel.breakdown({ ...ask(), by: 'referral' })).rows;
    assert.deepEqual(referral.map((r) => [r.label, r.counts.account]), [['Google Search', 1], ['Youtube', 1], ['Not answered', 8]]);
  });

  it('adds up in the sources, also the money', async () => {
    await story();
    await visit(9, {}, { ch: 'search', rh: 'www.google.com', uc: 'spring', lp: '/' });
    const a = await sources.sources({ ...ask(), by: 'channel' });
    assert.deepEqual(a.sum, { visitors: 1, accounts: 8, firstValue: 5, paid: 3, paying: 2, moneyPerMonth: 328 });
    const f = await funnel.funnel(ask());
    assert.deepEqual([a.sum.accounts, a.sum.firstValue, a.sum.paid], [f.accounts.total, step(f.accounts, 'value').count, step(f.accounts, 'paid').count]);
    for (const key of ['accounts', 'firstValue', 'paid', 'paying', 'moneyPerMonth']) assert.equal(a.rows.reduce((n, r) => n + r[key], 0), a.sum[key], key);
    assert.deepEqual((await sources.sources({ ...ask(), by: 'referrer' })).rows.map((r) => [r.key, r.visitors, r.accounts]), [['www.google.com', 1, 0], [null, null, 8]]);
  });

  it('lists who stopped, with a masked address and the state', async () => {
    const list = [];
    for (let i = 0; i < 12; i++) {
      const p = await person({ at: ago(i + 1), email: `anna${i}@example.com` });
      await h.refresh(p);
      list.push(p);
    }
    const q = { ...ask(), step: 'setup', state: 'all', page: 1, limit: 10 };
    const all = await funnel.stuck(q);
    assert.deepEqual([all.total, all.pages, all.rows.length, all.after], [12, 2, 10, 'verified']);
    assert.deepEqual(all.rows[0], {
      account: list[0].number, email: 'a***@example.com', createdAt: list[0].at.toISOString(), reachedAt: list[0].at.toISOString(),
      lastActiveDay: null, plan: 'free', channel: null, firstFeature: null, state: 'running',
    });
    assert.ok(!JSON.stringify(all).includes('anna'));
    const [running, lost] = [await funnel.stuck({ ...q, state: 'running', limit: 100 }), await funnel.stuck({ ...q, state: 'lost', limit: 100 })];
    assert.equal(running.total + lost.total, 12);
    assert.equal(running.total, 6, 'seven days ago at midnight is over');
    assert.equal((await funnel.stuck({ ...q, page: 2 })).rows.length, 2);
    const f = await funnel.funnel(ask());
    assert.deepEqual([step(f.accounts, 'setup').running, step(f.accounts, 'setup').lost], [running.total, lost.total], 'the same numbers as in the funnel');
  });

  it('shows weeks from Monday, and which steps are still open', async () => {
    await account(2);
    await account(40, { s6: 1 });
    const { rows } = await funnel.cohorts({ weeks: 8, filters: NONE });
    assert.equal(rows.length, 8);
    for (const r of rows) assert.equal(new Date(`${r.week}T00:00:00Z`).getUTCDay(), 1);
    assert.equal(rows.reduce((n, r) => n + r.counts.account, 0), 2);
    const recent = rows.filter((r) => r.counts.account).at(-1);
    assert.deepEqual([recent.running.setup, recent.running.value], [true, false]);
    assert.equal(Object.values(rows[0].running).some(Boolean), false);
  });
});

describe('visitors', () => {
  it('are counted apart from accounts, and left out when marked', async () => {
    await visit(20, { s2: 1, s3: 1, s4: 1 });
    await visit(20, { s2: 0 });
    await visit(3);
    await visit(20, {}, { x: 'returning' });
    await visit(20, {}, { x: 'device' });
    const { visitors, accounts, notes } = await funnel.funnel(ask());
    assert.deepEqual(table(visitors, 'count', 'running', 'lost'), { visited: [3, 0, 0], interest: [2, 1, 0], signup_start: [1, 0, 1], account: [1, 0, 0] });
    assert.deepEqual([visitors.steps[3].label, visitors.steps[3].source, accounts.total], ['Created an account', 'browser', 0]);
    assert.deepEqual([notes.excluded.returning, notes.excluded.device], [1, 1]);
  });

  it('follow the filters, and are not there with a plan', async () => {
    await visit(5, {}, { ch: 'ads', dv: 'm', ft: 'sitemap-checker' });
    await visit(5, {}, { ch: 'search' });
    await account(5, {}, { ch: 'ads', dv: 'm', pl: 'agency' });
    await account(5, {}, { ch: 'search', pl: 'free' });
    const n = async (f) => { const r = await funnel.funnel(ask(f)); return [r.visitors && r.visitors.total, r.accounts.total]; };
    assert.deepEqual(await n({}), [2, 2]);
    assert.deepEqual(await n({ channel: 'ads' }), [1, 1]);
    assert.deepEqual(await n({ device: 'phone' }), [1, 1]);
    assert.deepEqual(await n({ tool: 'sitemap-checker' }), [1, 0]);
    assert.deepEqual(await n({ plan: 'agency' }), [null, 1]);
  });
});

describe('the rules', () => {
  // The code of section 3.7 of the contract, word for word.
  const VISITORS = [['visited', 's1', 0], ['interest', 's2', 7], ['signup_start', 's3', 7], ['account', 's4', 7]];
  const ACCOUNTS = [['account', 's4', 0], ['verified', 's5', 1], ['setup', 's6', 7], ['value', 's7', 14], ['habit', 's8', 14], ['checkout', 's11', 30], ['paid', 's12', 7], ['kept', 's13', 31]];
  const reached = (r, S) => S.reduce((max, s, j) => (r[s[1]] ? j : max), 0);
  const start = (r, S, j) => { if (S[j][0] === 'habit') return +r.s4; for (let i = j - 1; i >= 0; i--) if (r[S[i][1]]) return +r[S[i][1]]; return NaN; };
  const limit = (r, S, j) => { const l = start(r, S, j) + S[j][2] * DAY; return S[j][0] === 'paid' && r.te ? Math.max(l, +r.te + 3 * DAY) : l; };

  it('give the same as the contract for 4,000 random rows, and always add up', () => {
    let seed = 7;
    const random = () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed / 0x80000000; };
    const now = Date.now();
    for (const S of [VISITORS, ACCOUNTS]) {
      const rows = Array.from({ length: 4000 }, () => {
        const r = { [S[0][1]]: new Date(now - random() * 90 * DAY) };
        for (const [, s] of S.slice(1)) if (random() < 0.6) r[s] = new Date(+r[S[0][1]] + (random() * 20 - 1) * DAY);
        if (random() < 0.2) r.te = new Date(now + (random() * 20 - 10) * DAY);
        if (random() < 0.2) r.en = new Date(now - random() * 10 * DAY);
        return r;
      });
      const steps = funnel.tally(rows, S, now);
      for (let j = 0; j < S.length; j++) {
        const at = rows.filter((r) => reached(r, S) === j - 1);
        const running = at.filter((r) => now < limit(r, S, j) && !(S[j][0] === 'kept' && r.en)).length;
        const over = j ? rows.filter((r) => reached(r, S) >= j - 1 && limit(r, S, j) <= now) : [];
        assert.equal(steps[j].count, rows.filter((r) => reached(r, S) >= j).length);
        assert.equal(steps[j].direct, rows.filter((r) => r[S[j][1]]).length);
        assert.deepEqual([steps[j].running, steps[j].lost], j ? [running, at.length - running] : [0, 0]);
        assert.deepEqual([steps[j].over, steps[j].made], [over.length, over.filter((r) => (r[S[j][1]] ? +r[S[j][1]] <= limit(r, S, j) : reached(r, S) > j)).length]);
        if (j) assert.equal(steps[j - 1].count, steps[j].count + steps[j].running + steps[j].lost, S[j][0]);
        assert.ok(steps[j].hours.every((x) => x >= 0), 'no negative time');
      }
    }
  });

  it('read a range as whole days, with the same length before', () => {
    const now = new Date('2026-12-29T10:15:00.000Z');
    const a = readRange({}, now);
    assert.deepEqual([a.range.first, a.range.last, a.range.days, a.previous.first, a.previous.last], ['2026-12-02', '2026-12-29', 28, '2026-11-04', '2026-12-01']);
    assert.deepEqual([a.range.from.toISOString(), a.range.to.toISOString()], ['2026-12-02T00:00:00.000Z', '2026-12-29T23:59:59.999Z']);
    const b = readRange({ from: '2026-12-01T13:00:00Z', to: '2026-12-03T01:00:00Z' }, now);
    assert.deepEqual([b.range.first, b.range.last, b.range.days, b.previous.first], ['2026-12-01', '2026-12-03', 3, '2026-11-28']);
    for (const bad of [{ from: '2026-12-01' }, { from: 'x', to: 'y' }, { from: '2026-12-05', to: '2026-12-01' }, { days: '400' }, { days: ['7', '9'] }, { days: { $gt: 1 } }]) {
      assert.throws(() => readRange(bad, now), RangeError, JSON.stringify(bad));
    }
    assert.equal(readRange({ days: MAX_DAYS }, now).range.days, 366);
    assert.deepEqual([pointsOf(a.range).size, pointsOf(readRange({ days: 92 }, now).range).every, pointsOf(readRange({ days: 93 }, now).range).every], [28, 'day', 'week']);
  });
});
