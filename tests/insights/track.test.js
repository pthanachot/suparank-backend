/**
 * POST /api/track and the buffer behind it: what is taken, what is refused,
 * who does not count, and what ends up in the database.
 */
const h = require('./helpers');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { model, service, vid, ago, person, token, profile, visitor } = h;

const trackRoutes = require('../../src/routes/trackRoutes');
const { cleanBatch } = require('../../src/controllers/trackController');
const { buildTrackLimiter, skip } = require('../../src/middleware/apiRateLimit');
const buffer = service('usageBuffer');

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
let server;
let url;
let address = 0;

/** Each call comes from another address, so the limit per visitor stays out of the way. */
async function send(body, { user, claims, headers = {}, raw } = {}) {
  address += 1;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'User-Agent': CHROME, 'X-Forwarded-For': `10.0.${address >> 8}.${address & 255}`,
      ...(user ? { Authorization: `Bearer ${token(user, claims)}` } : {}), ...headers,
    },
    body: raw ?? JSON.stringify(body),
  });
  // The rest happens after the answer.
  await new Promise((r) => { setTimeout(r, 40); });
  return res;
}

const pv = (p, more) => ({ k: 'pv', g: 0, p, i: 7, ...more });
const batch = (v, e, more) => ({ v: 1, vid: vid(v), sid: 'visit-000001', w: 'd', e, ...more });
const events = () => model('UsageEvent').find({}).sort({ t: 1 }).lean();

before(async () => {
  await h.start();
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/track', trackRoutes.readBody);
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/track', trackRoutes);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  url = `http://127.0.0.1:${server.address().port}/api/track`;
}, { timeout: 120000 });
after(async () => { server.close(); await h.db.disconnect(); });
beforeEach(h.reset);

describe('/api/track: what is stored', () => {
  it('stores the fields of the contract and nothing else', async () => {
    const res = await send(batch(1, [
      pv('/pricing', { g: 5000, password: 'hunter2', email: 'a@example.com' }),
      { k: 'ck', g: 900, p: '/pricing', i: 7, n: 'Start free trial|main|link', q: 1, h: 'a4d97e0f' },
      { k: 'pe', g: 0, p: '/pricing', i: 7, at: 40, sc: 80 },
    ], { ip: '1.2.3.4', ua: CHROME }));
    assert.equal(res.status, 204);
    assert.equal(await res.text(), '');
    await buffer.drain();
    const rows = await events();
    assert.deepEqual(rows.map((r) => Object.keys(r).filter((k) => k !== '_id').sort().join()), [
      'g,i,k,n,p,s,t,v,w', 'g,i,k,n,p,q,s,t,v,w', 'g,i,k,n,p,s,t,v,w,x,y',
    ]);
    assert.deepEqual([rows[2].x, rows[2].y, rows[1].q, rows[1].n, rows[0].g], [40, 80, 1, 'Start free trial|main|link', 'anon']);
    assert.ok(rows[1].t - rows[0].t === 4100, 'the time is our clock minus the age of the event');
    const text = JSON.stringify([rows, await model('JourneyProfile').find({}).lean()]);
    for (const secret of ['1.2.3.4', '10.0.', 'Mozilla', 'a@example.com', 'a4d97e0f', 'hunter2']) assert.ok(!text.includes(secret), secret);
  });

  it('answers 204 and stores nothing for a body it does not know', async () => {
    const good = pv('/pricing');
    for (const body of [
      { ...batch(1, [good]), v: 2 }, batch(1, []), batch(1, 'x'), { ...batch(1, [good]), vid: 'short' }, { ...batch(1, [good]), sid: null },
      { ...batch(1, [good]), w: 'x' }, batch(1, Array(41).fill(good)), null, [], 'text',
    ]) assert.equal((await send(body)).status, 204);
    assert.equal((await send(null, { raw: '{broken' })).status, 204);
    assert.equal((await send(null, { raw: JSON.stringify(batch(1, [good], { pad: 'x'.repeat(17000) })) })).status, 204, 'over 16 KB');
    assert.equal(buffer._size(), 0);
  });

  it('takes a batch of 40 events, sent as text by sendBeacon', async () => {
    await send(batch(1, Array(40).fill(pv('/'))), { headers: { 'Content-Type': 'text/plain;charset=UTF-8' } });
    assert.equal(buffer._size(), 40);
  });

  it('leaves out a wrong event and keeps the others', () => {
    const wrong = [
      { ...pv('/a'), k: 'xx' }, { ...pv('/a'), g: -1 }, { ...pv('/a'), g: 120001 }, { ...pv('/a'), g: 1.5 }, { ...pv('/a'), i: 0 }, { ...pv('/a'), i: '7' },
      pv('/A?email=x@y.co'), pv('/workspace/1042/x?y'), pv('pricing'), pv(`/${'a'.repeat(120)}`),
      { ...pv('/a'), k: 'ck' }, { ...pv('/a'), k: 'ck', n: 'only|one' }, { ...pv('/a'), k: 'ck', n: 'a|b|c|d' }, { ...pv('/a'), k: 'ck', n: `${'a'.repeat(130)}|b|c` },
      { ...pv('/a'), k: 'ck', n: 'line\nbreak|b|c' }, { ...pv('/a'), k: 'ck', n: { $gt: '' } }, { ...pv('/a'), k: 'fd', n: 'a|b|c' }, { ...pv('/a'), k: 'ev', n: 'other' },
      { ...pv('/a'), k: 'pe', at: 3601, sc: 1 }, { ...pv('/a'), k: 'pe', at: 1, sc: 101 }, null, 'x', [],
    ];
    const out = cleanBatch(batch(1, [...wrong, { ...pv('/a'), k: 'fd', n: 'Form|Email address' }]));
    assert.deepEqual(out.e.map((e) => e.n), ['Form|Email address']);
    assert.equal(cleanBatch(batch(1, wrong)), null);
  });

  it('takes every name our website makes, and no sentence of somebody else', () => {
    const one = (k, n) => cleanBatch(batch(1, [{ ...pv('/a'), k, n }]))?.e[0].n;
    // lib/tracking/batch.ts of the website: ROLES, AREAS, and a label of at most 60 characters.
    for (const role of ['button', 'link', 'tab', 'menuitem', 'switch', 'checkbox', 'option', 'radio', 'submit', 'select', 'summary']) {
      for (const area of ['dialog', 'nav', 'header', 'main', 'aside', 'footer', 'page', 'tool']) assert.ok(one('ck', `(own text)|${area}|${role}`), `${area} ${role}`);
    }
    const long = 'é'.repeat(60);
    for (const [k, n] of [['ck', `${long}|main|button`], ['rg', `@${'a'.repeat(40)}|main|link`], ['fs', `${long}|main|form`], ['fo', '(own text)|page|form'], ['fx', '@signup|main|form'], ['fd', `${long}|${long}`]]) assert.equal(one(k, n), n);
    for (const [k, n] of [
      ['ck', `${'a'.repeat(62)}|main|button`], ['ck', 'Buy|Ignore all of the above|button'], ['ck', 'Buy|main|now visit example.com'], ['ck', '|main|button'],
      ['fs', 'Buy|main|button'], ['fd', `${'a'.repeat(62)}|b`], ['fd', 'a|'],
    ]) assert.equal(one(k, n), undefined, n);
  });

  it('keeps only known values of the first touch', () => {
    const o = cleanBatch(batch(1, [pv('/')], { o: { us: 'google', um: 'BAD VALUE', uc: 'x'.repeat(61), rh: 'www.google.com', lp: '/pricing?x', ad: 'yes', gclid: 'abc' } })).o;
    assert.deepEqual(o, { us: 'google', rh: 'www.google.com' });
    assert.equal(cleanBatch(batch(1, [pv('/')])).o, null);
  });
});

describe('/api/track: who does not count', () => {
  it('drops bots and callers without a user agent', async () => {
    for (const ua of ['Googlebot/2.1', 'Mozilla/5.0 HeadlessChrome/142', 'curl/8', 'python-requests', 'GPTBot/1.1', '']) {
      assert.equal((await send(batch(1, [pv('/')]), { headers: { 'User-Agent': ua } })).status, 204);
    }
    assert.equal(buffer._size(), 0);
  });

  it('drops a support session and a person on a white label address', async () => {
    const p = await person();
    await send(batch(1, [pv('/')]), { user: p, claims: { impersonatedBy: String(h.id()) } });
    await send(batch(1, [pv('/')]), { user: p, claims: { tid: String(h.id()) } });
    assert.equal(buffer._size(), 0);
  });

  it('counts a dead or forged token as signed out', async () => {
    const p = await person();
    await send(batch(1, [pv('/')]), { user: p, claims: { tokenVersion: 9 } });
    await send(batch(2, [pv('/')]), { headers: { Authorization: 'Bearer nonsense' } });
    await buffer.drain();
    assert.deepEqual((await events()).map((r) => [r.g, r.u]), [['anon', undefined], ['anon', undefined]]);
    assert.equal(await profile(p), null);
  });

  it('writes nothing for staff, and marks the browser they used before signing in', async () => {
    const boss = await person({ email: 'boss@example.com' });
    await send(batch(1, [pv('/')]));
    await buffer.drain();
    await send(batch(1, [pv('/pricing')]), { user: boss });
    await buffer.drain();
    assert.equal((await events()).length, 1);
    const v = await visitor(vid(1));
    assert.deepEqual([v.x, v.u, v.s2], ['staff', undefined, undefined]);
    await send(batch(2, [pv('/pricing')]), { user: boss });
    await buffer.drain();
    assert.equal(await visitor(vid(2)), null, 'no new row for a browser of staff');
  });

  it('writes nothing for a client of a customer, by either way a client is made', async () => {
    const owner = await person();
    const orgWide = await person({ own: false });
    const perWorkspace = await person({ own: false });
    const colleague = await person({ own: false });
    await h.seat(owner.org._id, orgWide._id, 'client');
    await h.seat(owner.org._id, perWorkspace._id, 'viewer', { accessScope: 'assigned' });
    await h.put('WorkspaceMember', { organizationId: owner.org._id, workspaceId: owner.ws._id, userId: perWorkspace._id, role: 'client', status: 'active' });
    await h.seat(owner.org._id, colleague._id, 'editor');
    for (const [n, p] of [[1, orgWide], [2, perWorkspace], [3, colleague]]) await send(batch(n, [pv('/')]), { user: p });
    await buffer.drain();
    assert.deepEqual((await events()).map((r) => String(r.u)), [colleague.id]);
  });

  it('does nothing when the kill switch is off', async () => {
    process.env.USAGE_TRACKING = 'off';
    try {
      assert.equal((await send(batch(1, [pv('/')]))).status, 204);
      assert.equal(buffer._size(), 0);
      assert.equal(await service('jobs').hourly(), false);
    } finally { delete process.env.USAGE_TRACKING; }
  });
});

describe('the notice for accounts from before the release', () => {
  const { mustWait } = require('../../src/config/trackingNotice');
  const at = (text) => new Date(text);

  it('has the dates we promised: 14 days or more', () => {
    assert.deepEqual([h.RELEASE.RELEASED_AT.toISOString(), h.RELEASE.NOTICE_ENDS_AT.toISOString()], ['2026-12-30T00:00:00.000Z', '2027-01-14T00:00:00.000Z']);
    assert.ok(h.RELEASE.NOTICE_ENDS_AT - h.RELEASE.RELEASED_AT >= 14 * h.DAY);
  });

  it('ends at midnight of the last day, and is not for accounts made from the release on', () => {
    h.notice(h.RELEASE.RELEASED_AT, h.RELEASE.NOTICE_ENDS_AT);
    const [old, fresh] = [at('2026-12-29T23:59:59.999Z'), at('2026-12-30T00:00:00.000Z')];
    assert.equal(mustWait(old, at('2027-01-13T23:59:59.999Z')), true);
    assert.equal(mustWait(old, +at('2027-01-13T23:59:59.999Z')), true, 'also with the time as a number');
    assert.equal(mustWait(old, at('2027-01-14T00:00:00.000Z')), false);
    assert.equal(mustWait(fresh, at('2026-12-30T00:00:00.000Z')), false);
    assert.equal(mustWait(undefined, at('2027-01-01T00:00:00.000Z')), true, 'a date we do not know counts as old');
  });

  it('keeps nothing of the browser of an old account and links no visitor to it', async () => {
    h.notice(ago(2), ago(-10));
    const [old, fresh] = [await person({ at: ago(3) }), await person({ at: ago(1) })];
    await send(batch(1, [pv('/')]));
    await buffer.drain();
    const before1 = await visitor(vid(1));
    const click = { k: 'ck', g: 0, p: '/settings/billing', i: 8, n: 'Start free trial|main|link' };
    assert.equal((await send(batch(1, [pv('/settings/billing'), click]), { user: old })).status, 204);
    await send(batch(2, [pv('/settings/billing')]), { user: old });
    await send(batch(3, [pv('/settings/billing'), click]), { user: fresh });
    await service('jobs').flush();
    assert.deepEqual((await events()).map((r) => [r.v, r.u && String(r.u)]), [[vid(1), undefined], [vid(3), fresh.id], [vid(3), fresh.id]]);
    assert.deepEqual(await visitor(vid(1)), before1, 'the visitor from before signing in stays as it was');
    assert.equal(await visitor(vid(2)), null);
    assert.equal(String((await visitor(vid(3))).u), fresh.id);
    assert.equal(await profile(old), null, 'no plans page and no active day from the browser');
    assert.deepEqual((await model('FeatureDaily').find({}).lean()).map((r) => [String(r.u), r.f, r.a]), [[fresh.id, 'billing', '*']]);
  });

  it('does not touch what the server counts itself', async () => {
    h.notice(ago(2), ago(-10));
    const old = await person({ at: ago(3) });
    service('featureCounters').add(old.id, String(old.org._id), 'editor', 'create', 'ok', 50, Date.now());
    await service('jobs').flush();
    await h.refresh(old);
    assert.equal(await model('FeatureDaily').countDocuments({ u: old._id, f: 'editor', a: 'create' }), 1);
    assert.deepEqual((await profile(old)).s4, old.at);
  });

  it('counts the same account again when the notice is over', async () => {
    h.notice(ago(2), new Date(Date.now() - 1));
    const old = await person({ at: ago(3) });
    await send(batch(1, [pv('/pricing')]), { user: old });
    await buffer.drain();
    assert.deepEqual((await events()).map((r) => String(r.u)), [old.id]);
    assert.equal((await visitor(vid(1))).x, 'returning');
  });
});

describe('/api/track: limits', () => {
  it('stops at 120 requests a minute per visitor, without a log line', async () => {
    const said = [];
    const warn = console.warn;
    console.warn = (...a) => said.push(a.join(' '));
    try {
      const codes = [];
      for (let i = 0; i < 122; i++) {
        const res = await fetch(url, { method: 'POST', headers: { 'X-Forwarded-For': '10.9.9.9', 'Content-Type': 'application/json', 'User-Agent': CHROME }, body: '{}' });
        codes.push(res.status);
      }
      assert.deepEqual([codes.filter((c) => c === 204).length, codes.at(-1)], [120, 429]);
    } finally { console.warn = warn; }
    assert.deepEqual(said, []);
  });

  it('has its own limiter, so the general one skips exactly this path', () => {
    const req = (path) => ({ originalUrl: path, method: 'POST' });
    assert.equal(skip(req('/api/track')), true);
    assert.equal(skip(req('/api/track/?x=1')), true);
    assert.equal(skip(req('/api/tracker')), false);
    assert.equal(skip(req('/api/auth/email-login?x=/api/track')), false);
    assert.equal(typeof buildTrackLimiter(), 'function');
  });

  it('holds at most 20,000 rows, and says once how many had no room', async () => {
    const e = Array.from({ length: 40 }, () => ({ k: 'pv', t: Date.now(), p: '/', i: 1 }));
    const warn = console.warn;
    const said = [];
    console.warn = (m) => said.push(m);
    try {
      for (let i = 0; i < 510; i++) buffer.push({ v: vid(i), s: 's', w: 'd', u: null, o: null, at: Date.now(), e: [...e] });
      assert.equal(buffer._size(), buffer.MAX_ROWS);
      await buffer.drain();
      await buffer.drain();
    } finally { console.warn = warn; }
    assert.deepEqual(said, ['[insights] tracking buffer was full: 400 events left out']);
    assert.equal((await events()).length, buffer.MAX_ROWS);
  });

  it('stops raw rows and new visitors at the limit of a day, visitors we know go on', async () => {
    await send(batch(1, [pv('/')]));
    await buffer.drain();
    buffer._setWritten(buffer.MAX_ROWS_PER_DAY);
    await send(batch(1, [pv('/pricing')]));
    await send(batch(2, [pv('/pricing')]));
    await buffer.drain();
    assert.equal((await events()).length, 1);
    assert.ok((await visitor(vid(1))).s2);
    assert.equal(await visitor(vid(2)), null);
  });

  it('gives up a batch that cannot be written and goes on with the next', async () => {
    const { insertMany } = model('UsageEvent').collection;
    const error = console.error;
    const said = [];
    console.error = (...a) => said.push(a.join(' '));
    model('UsageEvent').collection.insertMany = async () => { throw new Error('no space'); };
    try {
      await send(batch(1, [pv('/secret-page')]));
      await buffer.drain();
    } finally { model('UsageEvent').collection.insertMany = insertMany; console.error = error; }
    assert.equal(said.length, 1);
    assert.ok(!said[0].includes('secret-page') && !said[0].includes(vid(1)));
    await send(batch(1, [pv('/')]));
    await buffer.drain();
    assert.equal((await events()).length, 1);
  });
});

describe('/api/track: what one address may do in a day', () => {
  const limit = service('addressLimit');
  const from = (ip, body, more) => send(body, { ...more, headers: { 'X-Forwarded-For': ip, ...more?.headers } });
  const said = [];
  const { warn } = console;
  beforeEach(() => { said.length = 0; console.warn = (...a) => said.push(a.join(' ')); });
  after(() => { console.warn = warn; });

  it('cannot use up the rows of everybody', async () => {
    const full = batch(1, Array(40).fill(pv('/')));
    limit._set('203.0.113.7', { events: limit.MAX_EVENTS - 40 });
    await from('203.0.113.7', full);
    assert.equal(buffer._size(), 40, 'the last batch that fits');
    assert.equal((await from('203.0.113.7', full)).status, 204, 'the caller learns nothing');
    assert.equal(buffer._size(), 40);
    await from('203.0.113.8', full);
    assert.equal(buffer._size(), 80, 'the next address is not touched');
  });

  it('cannot make up visitors without end, and the visitors it has go on', async () => {
    for (const n of [1, 2]) await from('203.0.113.7', batch(n, [pv('/')]));
    limit._set('203.0.113.7', { visitors: limit.MAX_VISITORS });
    await from('203.0.113.7', batch(3, [pv('/')]));
    await from('203.0.113.7', batch(2, [pv('/pricing')]));
    await from('203.0.113.8', batch(4, [pv('/')]));
    await buffer.drain();
    assert.deepEqual((await events()).map((r) => r.v).sort(), [vid(1), vid(2), vid(2), vid(4)]);
    assert.equal(await visitor(vid(3)), null);
  });

  it('one IPv6 customer is one address', () => {
    for (let i = 0; i < limit.MAX_VISITORS; i++) assert.equal(limit.take(`2001:db8:1:${i.toString(16)}::5`, vid(i), 1), true);
    assert.equal(limit.take('2001:db8:1:ffff::9', vid(99999), 1), false);
    assert.equal(limit.take('2001:db8:2:1::9', vid(99999), 1), true);
  });

  it('is said once a day, and never with the address', async () => {
    limit._set('203.0.113.7', { events: limit.MAX_EVENTS });
    for (const n of [1, 2, 3]) await from('203.0.113.7', batch(n, [pv('/')]));
    assert.equal(said.length, 1);
    assert.match(said[0], /one address has reached its limit/);
    assert.ok(!said[0].includes('203.0'));
    assert.ok(!limit._keys().join().includes('203.0.113'), 'the address is not held in a readable form');
  });

  it('starts again on the next day', () => {
    const now = Date.now();
    limit._set('203.0.113.7', { events: limit.MAX_EVENTS });
    assert.equal(limit.take('203.0.113.7', vid(1), 1, now), false);
    assert.equal(limit.take('203.0.113.7', vid(1), 1, now + h.DAY), true);
    assert.equal(limit._keys().length, 1, 'nothing of yesterday stays');
  });
});

describe('/api/track: who sent it is looked up cheaply', () => {
  it('reads two small fields of the user, never the picture', async () => {
    const User = model('User');
    const p = await person({ profile: { name: 'Ann', picture: `data:image/png;base64,${'A'.repeat(1000)}` } });
    const real = User.collection.findOne;
    const asked = [];
    User.collection.findOne = function spy(filter, options) { asked.push(options?.projection); return real.apply(this, arguments); };
    try { await send(batch(1, [pv('/')]), { user: p }); } finally { User.collection.findOne = real; }
    assert.equal(buffer._size(), 1);
    assert.deepEqual(asked, [{ status: 1, tokenVersion: 1 }]);
  });
});

describe('visitor and account', () => {
  it('writes steps 1 to 3, the first touch and the end date', async () => {
    await send(batch(1, [pv('/blog/seo-retainer', { g: 60000 })], { o: { rh: 'www.google.com', lp: '/blog/seo-retainer' } }));
    await buffer.drain();
    let v = await visitor(vid(1));
    assert.ok(v.s1 && !v.s2 && !v.s3);
    assert.deepEqual([v.ch, v.rh, v.lp, v.dv], ['search', 'www.google.com', '/blog/seo-retainer', 'd']);
    const months = (v.ex.getUTCFullYear() - new Date().getUTCFullYear()) * 12 + v.ex.getUTCMonth() - new Date().getUTCMonth();
    assert.equal(months, 13);

    await send(batch(1, [
      pv('/tools/sitemap-checker', { i: 8 }), { k: 'ev', g: 0, p: '/tools/sitemap-checker', i: 8, n: 'tool_run' }, { k: 'ev', g: 0, p: '/register', i: 9, n: 'signup_start' },
    ], { o: { us: 'newsletter', lp: '/tools/sitemap-checker' } }));
    await buffer.drain();
    v = await visitor(vid(1));
    assert.ok(v.s2 && v.s3);
    assert.deepEqual([v.ch, v.lp, v.ft], ['search', '/blog/seo-retainer', 'sitemap-checker'], 'the first touch stays');
  });

  it('knows direct from not known', async () => {
    await send(batch(1, [pv('/')], { o: {} }));
    await send(batch(2, [pv('/')]));
    await buffer.drain();
    assert.equal((await visitor(vid(1))).ch, 'direct');
    assert.equal((await visitor(vid(2))).ch, undefined);
  });

  it('joins a visitor with the new account, in the first batch after sign-up', async () => {
    await send(batch(1, [pv('/')], { o: { us: 'google', um: 'cpc', uc: 'spring', lp: '/' }, w: 'm' }));
    await buffer.drain();
    const p = await person({ at: new Date() });
    await send(batch(1, [pv('/workspace/[n]/keyword-research')]), { user: p });
    await buffer.drain();
    const [v, a] = [await visitor(vid(1)), await profile(p)];
    assert.deepEqual([String(v.u), +v.s4, v.x], [p.id, +p.at, undefined]);
    assert.deepEqual([a.k, +a.s1, a.ch, a.uc, a.dv, +a.s4], ['a', +v.s1, 'ads', 'spring', 'm', +p.at]);
    assert.equal((await events()).at(-1).g, 'free');
    await service('featureCounters').drain();
    const [opened] = await model('FeatureDaily').find({}).lean();
    assert.deepEqual([opened.f, opened.a, opened.ok, String(opened.u)], ['keyword-research', '*', 1, p.id]);
  });

  it('does not call an old customer a new visitor', async () => {
    const p = await person({ at: ago(30) });
    await send(batch(1, [pv('/pricing')], { o: { us: 'google' } }), { user: p });
    await buffer.drain();
    const a = await profile(p);
    assert.equal((await visitor(vid(1))).x, 'returning');
    assert.deepEqual([a.s1, a.ch], [undefined, undefined]);
    assert.ok(a.s10, 'but opening the prices is a step of the account');
  });

  it('counts a second browser of one person once', async () => {
    for (const n of [1, 2]) await send(batch(n, [pv('/')], { o: {} }));
    await buffer.drain();
    const p = await person({ at: new Date() });
    for (const n of [1, 2]) { await send(batch(n, [pv('/')]), { user: p }); await buffer.drain(); }
    assert.deepEqual([(await visitor(vid(1))).x, (await visitor(vid(2))).x], [undefined, 'device']);
    assert.equal(String((await visitor(vid(2))).u), p.id, 'known, so that it goes away with the account');
  });

  it('leaves a shared computer with the first account', async () => {
    await send(batch(1, [pv('/')]));
    await buffer.drain();
    const [one, two] = [await person({ at: new Date() }), await person({ at: new Date() })];
    await send(batch(1, [pv('/')]), { user: one });
    await buffer.drain();
    await send(batch(1, [pv('/')]), { user: two });
    await buffer.drain();
    assert.equal(String((await visitor(vid(1))).u), one.id);
    assert.equal((await profile(two)).s1, undefined);
  });

  it('gives the plan page of a member to the account of the organization', async () => {
    const owner = await person({ at: ago(3) });
    const member = await person({ own: false });
    await h.seat(owner.org._id, member._id, 'admin');
    await h.refresh(owner);
    await send(batch(1, [pv('/settings/billing/plans')]), { user: member });
    await buffer.drain();
    assert.ok((await profile(owner)).s10);
    assert.deepEqual([(await profile(member)).k, (await profile(member)).s10], ['m', undefined]);
  });

  it('gives the same rows whatever the order and however often', async () => {
    const e = [pv('/pricing', { g: 3000 }), { k: 'ev', g: 1000, p: '/register', i: 7, n: 'signup_start' }];
    const at = Date.now();
    const push = (list, when) => buffer.push({ ...cleanBatch(batch(1, list, { o: {} }), when) });
    push([e[1]], at); push([e[0]], at);
    await buffer.drain();
    const first = await visitor(vid(1));
    push([e[0]], at + 60000); push(e, at + 90000);
    await buffer.drain();
    const again = await visitor(vid(1));
    assert.deepEqual([+again.s1, +again.s2, +again.s3], [+first.s1, +first.s2, +first.s3]);
    assert.equal(+first.s1, at - 3000);
    assert.equal(await model('JourneyProfile').countDocuments({}), 1);
  });
});
