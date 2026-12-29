/**
 * /api/admin/insights: the answers have the same fields as the examples the
 * admin pages are built with (tests/insights/fixtures is a copy of them), the
 * numbers of features and buttons are right, and only an admin gets in.
 */
const h = require('./helpers');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { model, service, ago, vid, person, token, put } = h;

const routes = require('../../src/routes/adminInsightsRoutes');
const fixture = (name) => require(`./fixtures/${name}.json`);
const day = (n) => ago(n).toISOString().slice(0, 10);

let server;
let base;
let boss;

async function get(path, { as = boss, claims, method = 'GET' } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: as ? { Authorization: `Bearer ${token(as, claims)}` } : {} });
  return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() };
}
const answer = async (path) => {
  const r = await get(path);
  assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.body)}`);
  assert.equal(r.cache, 'no-store');
  return r.body;
};

// The keys of the welcome questions come from the browser, so a key can be any word.
it('a key that is also a word of JavaScript stays plain text', () => {
  const { LABELS } = require('../../src/services/insights/labels');
  for (const kind of ['plan', 'businessType', 'teamSize', 'role', 'referral']) assert.equal(LABELS[kind]('constructor'), 'constructor', kind);
  assert.equal(LABELS.plan('professional'), 'Pro');
});

/** The names of all fields with the kind of value, "null" fitting everything. */
function shape(value) {
  if (Array.isArray(value)) return value.length ? [value.map(shape).reduce(merge)] : [];
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]));
  return value === null ? 'null' : typeof value;
}
function merge(a, b) {
  if (a === 'null') return b;
  if (b === 'null') return a;
  if (Array.isArray(a) && Array.isArray(b)) return a.length && b.length ? [merge(a[0], b[0])] : a.length ? a : b;
  if (typeof a === 'object' && typeof b === 'object') return Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [k, k in a && k in b ? merge(a[k], b[k]) : 'only in some rows']));
  return a === b ? a : `${a} or ${b}`;
}
/** Differences between two shapes. Null and an empty list fit everything. */
function differences(a, b, at = '') {
  if (a === 'null' || b === 'null') return [];
  if (Array.isArray(a) && Array.isArray(b)) return a.length && b.length ? differences(a[0], b[0], `${at}[]`) : [];
  if (typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = [Object.keys(a).join(), Object.keys(b).join()];
    return [...(keys[0] === keys[1] ? [] : [`${at || 'answer'}: ${keys[0]} instead of ${keys[1]}`]), ...Object.keys(a).filter((k) => k in b).flatMap((k) => differences(a[k], b[k], `${at}.${k}`))];
  }
  return a === b ? [] : [`${at}: ${JSON.stringify(a)} instead of ${JSON.stringify(b)}`];
}
const sameFields = (body, name) => assert.deepEqual(differences(shape(body), shape(fixture(name))), [], name);
/** The empty answers must be equal, apart from the dates. */
const sameEmpty = (body, name, instead = {}) => {
  const strip = ({ range: _r, previous: _p, meta: _m, peopleFrom: _f, ...rest }) => rest;
  assert.deepEqual(strip(body), strip({ ...fixture(name), ...instead }), name);
  assert.deepEqual([body.meta.rolledUpTo, body.meta.firstBrowserDay], [null, null]);
};

before(async () => {
  await h.start();
  const app = express();
  app.use(express.json());
  app.use('/api/admin/insights', routes);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/admin/insights`;
}, { timeout: 120000 });
after(async () => { server.close(); await h.db.disconnect(); });
beforeEach(async () => { await h.reset(); boss = await person({ email: 'boss@example.com' }); });

const ALL = ['/funnel', '/funnel/breakdown?by=channel', '/funnel/cohorts', '/funnel/stuck?step=value', '/features', '/features/editor', '/buttons/pages', '/buttons?page=/pricing', '/sources'];

describe('who gets in', () => {
  it('only an admin, on every address', async () => {
    const p = await person();
    const list = [...ALL.map((path) => [path, 'GET']), [`/accounts/${p.number}/open`, 'POST']];
    const routesOfRouter = routes.stack.filter((l) => l.route).length;
    assert.equal(list.length, routesOfRouter, 'a new address needs a line in this test');
    for (const [path, method] of list) {
      assert.equal((await get(path, { as: null, method })).status, 401, path);
      assert.equal((await get(path, { as: p, method })).status, 403, path);
      assert.equal((await get(path, { claims: { impersonatedBy: String(p._id) }, method })).status, 403, path);
    }
  });
});

describe('the fields', () => {
  it('are those of the empty examples when there is nothing', async () => {
    sameEmpty(await answer('/funnel'), 'funnel-empty');
    sameEmpty(await answer('/buttons?page=/pricing'), 'buttons-empty');
    sameEmpty(await answer('/sources'), 'sources-empty');
    const f = await answer('/features');
    const order = (rows) => [...rows].sort((a, b) => (a.key < b.key ? -1 : 1));
    assert.deepEqual(order(f.rows), order(fixture('features-empty').rows));
    sameEmpty({ ...f, rows: [] }, 'features-empty', { rows: [] });
  });

  it('are those of the examples when there are data', async () => {
    await filled();
    sameFields(await answer('/funnel'), 'funnel');
    sameFields(await answer('/funnel?plan=free'), 'funnel');
    for (const by of ['channel', 'landing', 'device', 'tool', 'feature', 'plan', 'businessType', 'teamSize', 'role', 'referral']) sameFields(await answer(`/funnel/breakdown?by=${by}`), 'funnel-breakdown');
    sameFields(await answer('/funnel/cohorts?weeks=4'), 'funnel-cohorts');
    sameFields(await answer('/funnel/stuck?step=value&limit=10'), 'funnel-stuck');
    sameFields(await answer('/features'), 'features');
    sameFields(await answer('/features/editor'), 'feature-detail');
    sameFields(await answer('/buttons/pages'), 'button-pages');
    sameFields(await answer('/buttons?page=/pricing&device=desktop'), 'buttons');
    for (const by of ['channel', 'campaign', 'landing', 'referrer']) sameFields(await answer(`/sources?by=${by}`), 'sources');
    const text = JSON.stringify(await Promise.all(ALL.map(answer)));
    assert.ok(!/visitor-0|@example\.com"/.test(text.replace(/\*\*\*@example\.com"/g, '')), 'no visitor id and no full address in any answer');
  });

  it('say 400 or 404 for a wrong question', async () => {
    const wrong = {
      400: ['/funnel?days=500', '/funnel?from=2026-01-01', '/funnel?channel=nothing', '/funnel?device=tv', '/funnel?plan=gold', '/funnel?tool=<b>', '/funnel?channel[$ne]=x',
        '/funnel/breakdown', '/funnel/breakdown?by=email', '/funnel/cohorts?weeks=3', '/funnel/stuck', '/funnel/stuck?step=account', '/funnel/stuck?step=value&limit=5',
        '/funnel/stuck?step=value&state=x', '/buttons', '/buttons?page=pricing', '/buttons?page=/pricing&device=x', '/sources?by=device'],
      404: ['/features/nothing', '/features/__proto__'],
    };
    for (const [code, paths] of Object.entries(wrong)) {
      for (const path of paths) {
        const r = await get(path);
        assert.deepEqual([r.status, typeof r.body.error], [Number(code), 'string'], path);
      }
    }
  });

  it('are kept for five minutes per address', async () => {
    const first = await answer('/funnel');
    await put('JourneyProfile', { k: 'a', u: h.id(), o: [h.id()], s4: ago(1) });
    assert.deepEqual(await answer('/funnel'), first);
    assert.equal((await answer('/funnel?days=7')).accounts.total, 1);
  });

  it('do not keep an error', async () => {
    const { collection } = model('JourneyProfile');
    const { find } = collection;
    const error = console.error;
    console.error = () => {};
    collection.find = () => { throw new Error('away'); };
    try { assert.equal((await get('/funnel')).status, 500); } finally { collection.find = find; console.error = error; }
    assert.equal((await get('/funnel')).status, 200);
  });
});

/** Some of everything, so that every list has a row. */
async function filled() {
  const o = { bt: 'marketing_agency', ts: '2_5', rl: 'seo_manager', rs: ['youtube'] };
  for (let i = 0; i < 25; i++) {
    const p = await person({ at: ago(20) });
    await put('JourneyProfile', { k: 'a', u: p._id, o: [p.org._id], s1: ago(21), s4: ago(20), s5: ago(20), s6: ago(19), ...(i < 22 ? { s7: ago(18), s12: ago(10) } : {}), pl: i % 2 ? 'free' : 'standard', mo: 29, ch: 'search', dv: 'd', ft: 'sitemap-checker', lp: '/', uc: 'spring', rh: 'www.google.com', ff: 'editor', ob: o, la: day(1) });
    await put('JourneyProfile', { k: 'v', v: vid(i), u: p._id, s1: ago(21), s4: ago(20), ...(i < 22 ? { s12: ago(10) } : {}), ch: 'search', dv: 'd', lp: '/', ft: 'sitemap-checker', uc: 'spring', rh: 'www.google.com' });
    await model('FeatureDaily').collection.insertOne({ d: day(12), o: p.org._id, u: p._id, f: 'editor', a: 'create', ok: 1, lim: 1, h2: 2, pl: 'free', ft: ago(12) });
    const row = (k, more) => ({ t: ago(12, 1), k, p: '/pricing', n: '', v: vid(i), s: 's', i, g: 'anon', w: 'd', ...more });
    await model('UsageEvent').collection.insertMany([row('pv'), row('pe', { x: 30, y: 50 }), row('ck', { n: 'Yearly|main|switch', q: 1 }), row('ck', { n: '@pricing-pro|main|button', q: 1 }),
      row('fs', { n: '@newsletter-footer|footer|form' }), row('fx', { n: '@newsletter-footer|footer|form' }), row('fd', { n: '@newsletter-footer|Email address' })]);
  }
  await service('rollupService').rollRecent();
}

describe('features', () => {
  const use = (u, o, days, more = {}) => model('FeatureDaily').collection.insertMany(days.map((n) => ({ d: day(n), o, u, f: 'editor', a: 'create', ok: 1, pl: 'free', ft: ago(n), ...more })));

  it('have the numbers counted by hand', async () => {
    const [u, o] = [Array.from({ length: 9 }, () => h.id()), Array.from({ length: 9 }, () => h.id())];
    await use(u[1], o[1], [20, 18]); // again within 7 days
    await use(u[2], o[2], [20], { pl: 'standard' }); // not again
    await use(u[3], o[3], [3]); // too early to say
    await use(u[4], o[4], [40, 15]); // first use 40 days ago, again on day 25
    await use(u[5], o[5], [40, 30]); // on day 10 only
    await use(u[6], o[6], [80, 40]); // 40 days ago was not the first use
    await use(u[7], o[7], [5], { f: 'keyword-research', a: 'search' });
    await use(u[8], o[8], [5], { a: 'open' }); // looked at an article: not used
    await use(u[1], o[1], [18], { a: 'edit', ok: 3, lim: 2, err: 1, h1: 3, h3: 3 });
    await use(u[1], o[1], [18, 17], { a: '*', ok: 4 });
    await use(null, null, [9], { a: 'open', ok: 0, err: 5 });
    await use(boss._id, boss.org._id, [2]); // staff
    await put('JourneyProfile', { k: 'a', u: u[2], o: [o[2]], s4: ago(50), s12: ago(30) });
    await put('JourneyProfile', { k: 'a', u: u[7], o: [o[7]], s4: ago(50), s12: ago(40), en: ago(20) });
    const list = await answer('/features');
    assert.deepEqual([list.activeAccounts, list.payingAccounts, list.total, list.rows[0].key], [5, 1, 34, 'editor']);
    const { points, ...row } = list.rows[0];
    assert.deepEqual(row, {
      key: 'editor', name: 'Content editor', area: 'write', plan: 'all', openedPeople: 1, people: 4, accounts: 4, times: 17, signedOutTimes: 5, previousTimes: 4,
      successShare: null, errors: 6, limits: 2, limitPeople: 1, medianSeconds: 0.3, again7: { share: null, of: 3 }, week4: { share: null, of: 2 }, freePeople: 3, paidPeople: 1,
      payShare: { users: { share: null, of: 4 }, others: { share: null, of: 1 } },
    });
    assert.deepEqual([points.length, points.reduce((a, b) => a + b, 0), points[27 - 18]], [28, 17, 7]);
    assert.equal(list.rows.find((r) => r.key === 'editor').people, 4, 'staff is not in it');
    assert.equal(list.rows.find((r) => r.key === 'content-score').openedPeople, null, 'has no page of its own');

    const { feature, actions, plans } = await answer('/features/editor');
    assert.deepEqual(feature, list.rows[0]);
    assert.deepEqual(actions.filter((a) => a.times).map((a) => [a.key, a.people, a.times, a.ok, a.limits, a.errors]), [['open', 1, 6, 1, 0, 5], ['edit', 1, 6, 3, 2, 1], ['create', 4, 5, 5, 0, 0]]);
    assert.deepEqual(plans, [{ plan: 'free', people: 3, times: 11 }, { plan: 'standard', people: 1, times: 1 }, { plan: 'professional', people: 0, times: 0 }, { plan: 'agency', people: 0, times: 0 }]);
  });

  it('count somebody as new again after 90 days without a use', async () => {
    await use(h.id(), h.id(), [145, 40]); // the 90 days before the first of 28 + 28 days go from day 145 to day 56
    await use(h.id(), h.id(), [146, 40]);
    assert.equal((await answer('/features')).rows[0].week4.of, 1);
  });

  it('take the higher plan when somebody changed it on the last day', async () => {
    const [u, o] = [h.id(), h.id()];
    await use(u, o, [5], { pl: 'agency' });
    await use(u, o, [5], { a: 'edit', pl: 'free' });
    await use(u, o, [9], { a: 'edit', pl: 'professional' });
    const [row] = (await answer('/features')).rows;
    assert.deepEqual([row.people, row.freePeople, row.paidPeople], [1, 0, 1]);
    assert.deepEqual((await answer('/features/editor')).plans.map((p) => [p.plan, p.people]), [['free', 0], ['standard', 0], ['professional', 0], ['agency', 1]]);
  });

  it('count an account with two organizations once when it used one of them', async () => {
    for (let i = 0; i < 20; i++) {
      const [u, first, second] = [h.id(), h.id(), h.id()];
      await use(u, first, [5]);
      await put('JourneyProfile', { k: 'a', u, o: [first, second], s4: ago(50), s12: ago(30) });
    }
    const list = await answer('/features');
    assert.deepEqual([list.activeAccounts, list.payingAccounts], [20, 20]);
    assert.deepEqual(list.rows.find((r) => r.key === 'keyword-research').payShare.others, { share: 1, of: 20 });
  });

  it('give a share from 20 people on, and put yes and no on the right side', async () => {
    for (let i = 0; i < 20; i++) await use(h.id(), h.id(), i < 5 ? [20, 14] : [20]);
    const [row] = (await answer('/features')).rows;
    assert.deepEqual([row.again7, row.successShare, row.payShare.users], [{ share: 0.25, of: 20 }, 1, { share: 0, of: 20 }]);
  });

  it('count visitors for the free tools', async () => {
    const pv = (n, p) => ({ t: ago(3), k: 'pv', p, n: '', v: vid(n), s: 's', i: 1, g: 'anon', w: 'd' });
    await model('UsageEvent').collection.insertMany([pv(1, '/tools/sitemap-checker'), pv(1, '/tools/schema-markup-generator/article'), pv(2, '/tools'), pv(3, '/toolshed'), pv(4, '/pricing')]);
    const row = (await answer('/features')).rows.find((r) => r.key === 'free-tools');
    assert.deepEqual([row.openedPeople, row.people], [2, 0]);
  });

  it('find the middle time inside a bucket', () => {
    const { medianSeconds } = service('features');
    assert.equal(medianSeconds({}), null);
    assert.equal(medianSeconds({ h0: 2 }), 0.1);
    assert.equal(medianSeconds({ h2: 10 }), 0.7, 'halfway from 0.3 to 1 second');
    assert.equal(medianSeconds({ h1: 5, h4: 15 }), 5.3);
    assert.equal(medianSeconds({ h7: 3 }), 120);
  });
});

describe('buttons', () => {
  const raw = (rows) => model('UsageEvent').collection.insertMany(rows.map((r) => ({ t: ago(3, 2), k: 'ck', p: '/pricing', n: '', s: 's', i: 1, g: 'anon', w: 'd', ...r })));

  it('have the numbers counted by hand', async () => {
    const A = 'Start free trial|main|link';
    const B = '@pricing-pro|main|button';
    for (let i = 0; i < 20; i++) await raw([{ k: 'pv', v: vid(i), i }]);
    await raw([
      { v: vid(1), i: 1, n: A, q: 1 }, { v: vid(1), i: 1, n: A, q: 2 }, { v: vid(2), i: 2, n: A, w: 'm' }, { v: vid(3), i: 3, n: B }, { k: 'rg', v: vid(1), i: 1, n: A },
      { v: vid(4), i: 4, n: '(own text)|main|button' }, { v: vid(1), i: 9, n: A, t: ago(30) },
      { k: 'pe', v: vid(1), i: 1, x: 40, y: 100 }, { k: 'pe', v: vid(2), i: 2, x: 21, y: 50 },
      { k: 'fs', v: vid(1), n: '@newsletter-footer|footer|form' }, { k: 'fx', v: vid(1), n: '@newsletter-footer|footer|form' }, { k: 'fo', v: vid(1), n: '@newsletter-footer|footer|form' },
      { k: 'fd', v: vid(1), n: '@newsletter-footer|Email address' }, { k: 'pv', p: '/', v: vid(1), i: 5 },
    ]);
    // 1 paid after the click, 2 before it, 3 did not pay.
    await put('JourneyProfile', { k: 'v', v: vid(1), s4: ago(9), s12: ago(2) });
    await put('JourneyProfile', { k: 'v', v: vid(2), s4: ago(9), s12: ago(5) });
    await service('rollupService').rollRecent();
    const b = await answer('/buttons?page=/pricing');
    assert.deepEqual(b.stats, { views: 20, people: 20, clicks: 5, activeSeconds: 31, scrollShare: 0.75, previousViews: 0 });
    const { points, ...first } = b.rows[0];
    assert.deepEqual(first, {
      id: A, label: 'Start free trial', track: null, area: 'main', role: 'link', clicks: 3, people: 2, viewShare: 0.1, previousClicks: 1,
      laterPaid: { share: null, of: 2 }, rage: 1, dead: { share: null, of: 2 },
    });
    assert.deepEqual([points.length, points[24]], [28, 3]);
    assert.deepEqual(b.rows.slice(1).map((r) => [r.label, r.track]).sort(), [['(own text)', null], ['pricing-pro', 'pricing-pro']]);
    assert.deepEqual([...b.clicked].sort(), ['@pricing-pro', 'Start free trial'].sort());
    assert.deepEqual(b.forms, [{ form: '@newsletter-footer', started: 1, sent: 1, failed: 1, fields: [{ field: 'Email address', failed: 1 }] }]);
    const phone = await answer('/buttons?page=/pricing&device=phone');
    assert.deepEqual([phone.stats.views, phone.rows.map((r) => [r.clicks, r.people, r.viewShare])], [0, [[1, 1, null]]]);
    assert.deepEqual((await answer('/buttons/pages')).rows, [{ page: '/pricing', views: 20, people: 20, clicks: 5 }, { page: '/', views: 1, people: 1, clicks: 0 }]);
  });

  it('count a later payment of a visitor, and not an earlier one', async () => {
    for (let i = 0; i < 20; i++) {
      await raw([{ v: vid(i), n: 'Yearly|main|switch' }]);
      if (i < 9) await put('JourneyProfile', { k: 'v', v: vid(i), s4: ago(9), s12: i < 4 ? ago(1) : ago(6) });
    }
    await service('rollupService').rollRecent();
    assert.deepEqual((await answer('/buttons?page=/pricing')).rows[0].laterPaid, { share: 0.2, of: 20 });
  });

  it('say from which day on people are known', async () => {
    assert.equal((await answer('/buttons?page=/pricing&days=90')).peopleFrom, ago(44).toISOString());
    assert.equal((await answer('/buttons?page=/pricing&days=7')).peopleFrom, ago(6).toISOString());
  });
});

describe('opening an account', () => {
  it('writes to the admin log, then shows the address', async () => {
    const p = await person({ email: 'amber@example.com' });
    const r = await get(`/accounts/${p.number}/open`, { method: 'POST' });
    assert.deepEqual(r.body, { account: p.number, email: 'amber@example.com' });
    sameFields(r.body, 'account-open');
    const [log] = await model('AdminAuditLog').find({}).lean();
    assert.deepEqual([log.action, log.targetType, log.targetId, log.actorEmail, String(log.actorUserId)], ['admin.insights.account_open', 'user', String(p.number), 'boss@example.com', boss.id]);
    assert.ok(!JSON.stringify(log).includes('amber'));
  });

  it('shows no address when the log cannot be written', async () => {
    const p = await person({ email: 'amber@example.com' });
    const Log = model('AdminAuditLog');
    const { create } = Log;
    const error = console.error;
    console.error = () => {};
    Log.create = async () => { throw new Error('away'); };
    try {
      const r = await get(`/accounts/${p.number}/open`, { method: 'POST' });
      assert.equal(r.status, 500);
      assert.ok(!JSON.stringify(r.body).includes('amber'));
    } finally { Log.create = create; console.error = error; }
  });

  it('knows neither a deleted account nor a wrong number', async () => {
    const p = await person({ status: 'deleted' });
    assert.equal((await get(`/accounts/${p.number}/open`, { method: 'POST' })).status, 404);
    assert.equal((await get('/accounts/abc/open', { method: 'POST' })).status, 400);
    assert.equal(await model('AdminAuditLog').countDocuments({}), 0);
  });
});
