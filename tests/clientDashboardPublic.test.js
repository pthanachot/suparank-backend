/**
 * The client link of a dashboard, over real HTTP (tests/helpers/dashboardRig.js):
 * what a visitor may see and ask, the password and its limit, end dates, turning
 * off and on, a new address, a paused plan, and whose brand the page carries.
 *   node --test tests/clientDashboardPublic.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const rig = require('./helpers/dashboardRig');
const { call, W, P, tile, doc } = rig;
const view = require('../src/services/dashboards/publicView');
const share = require('../src/services/dashboards/share');
const service = require('../src/services/dashboards/service');

before(rig.start, { timeout: 120000 });
after(rig.stop);
beforeEach(rig.reset);

const secret = (text) => ({ 'x-report-password': `b64.${Buffer.from(text, 'utf8').toString('base64url')}` });
const codeOf = (r) => [r.status, r.body && r.body.code];

/** A published dashboard with a link: { t, d, at, token (of the owner), link, sources }. */
async function shared(tag, { plan, options = {}, body = {} } = {}) {
  const t = await rig.seedOrg(tag, plan);
  const sources = await rig.addSources(t, t.wsA);
  const token = t.owner.token;
  const made = await call('POST', W(t.wsA), { token, body: { name: 'Monthly view', clientName: 'Harbor Dental', doc: doc(), sources, ...body } });
  assert.equal(made.status, 201, made.raw);
  const d = made.body.dashboard;
  const at = W(t.wsA, `/${d.id}`);
  assert.equal((await call('POST', `${at}/publish`, { token, body: {} })).status, 200);
  const s = await call('POST', `${at}/share`, { token, body: options });
  assert.equal(s.status, 201, s.raw);
  return { t, d, at, token, sources, link: s.body.share.url.split('/').pop(), share: s.body.share };
}

test('the page: published state, brand and ranges, and nothing about how it was made', async () => {
  const x = await shared('page');
  await call('PATCH', x.at, { token: x.token, body: { rev: 1, name: 'Working title', draft: doc({ tabs: [{ id: 'z', name: 'Draft page', tiles: [tile('zz')] }] }) } });
  const r = await call('GET', P(x.link));
  assert.equal(r.status, 200, r.raw);
  assert.match(r.headers['cache-control'], /no-store/);
  assert.match(r.headers['x-robots-tag'], /noindex/);
  assert.deepEqual([r.body.name, r.body.clientName], ['Monthly view', 'Harbor Dental']);
  assert.deepEqual(r.body.doc.tabs.map((tab) => tab.id), ['search', 'website']);
  assert.deepEqual(r.body.ranges.slice(0, 7), ['7d', '28d', '90d', '6m', '12m', 'this_month', 'last_month']);
  assert.equal(r.body.ranges.length, 19, 'and the last 12 whole months');
  assert.deepEqual(r.body.engines, ['chatgpt', 'perplexity']);
  for (const hidden of ['Working title', 'Draft page', x.sources.siteId, x.sources.monitorId, String(x.t.org._id), x.d.id, 'sc-domain', '"rev"', '"sources"']) {
    assert.ok(!r.raw.includes(hidden), hidden);
  }
  assert.equal(rig.asked.length, 0);
});

test('addresses that are not ours: one plain 404', async () => {
  const x = await shared('guess');
  for (const bad of ['a'.repeat(64), 'short', x.link.toUpperCase(), `${x.link}0`, '%00', '..%2f..', x.d.id]) {
    for (const rest of ['', '/data', '/meta']) {
      const r = await call('GET', P(bad, rest));
      assert.equal(r.status, 404, `${bad}${rest}`);
      assert.ok(!r.raw.includes('Org guess'));
    }
  }
  assert.equal((await call('POST', P(x.link), { body: {} })).status, 404, 'reading only');
});

test('a row keeps what its tile shows, and nothing else', () => {
  const shown = { kind: 'prompt', metric: 'ai.mentions', direction: 'up', of: 4, flag: 'new', position: 6.2, url: 'https://example.com/a' };
  const out = view.publicAnswer({
    generatedAt: 'now',
    autoMarks: [],
    results: {
      changes: { status: 'ok', notes: ['source_missing', 'property_forbidden', 'Token expired for owner@example.com'], rows: [{ key: 'k', label: 'Best clinic', values: { 'ai.mentions': 4 }, previous: { 'ai.mentions': 1 }, meta: { ...shown, promptId: 'secret' }, trackerId: 'secret' }] },
      short: { status: 'ok', parts: { gsc: { status: 'needs_reconnect', message: 'secret' } } },
    },
  });
  assert.deepEqual(out.results.changes.rows, [{ key: 'k', label: 'Best clinic', values: { 'ai.mentions': 4 }, previous: { 'ai.mentions': 1 }, meta: shown }]);
  assert.deepEqual(out.results.changes.notes, ['source_missing']);
  assert.deepEqual(out.results.short.parts.gsc, { status: 'unavailable', notes: [] });
});

test('data: one page of the published document, only presets and months, never free numbers', async () => {
  const x = await shared('data');
  const get = (query = '') => call('GET', P(x.link, `/data${query}`));
  const first = await get();
  assert.equal(first.status, 200, first.raw);
  assert.match(first.headers['cache-control'], /no-store/);
  assert.deepEqual(Object.keys(first.body.results).sort(), ['clicks', 'line']);
  assert.equal(rig.asked.length, 1, 'one call for the whole page');
  assert.deepEqual([rig.asked[0].ctx.audience, rig.asked[0].ctx.siteId], ['client', x.sources.siteId]);
  assert.doesNotMatch(first.raw, /secret|propertyId|monitorId|internal/);

  await get('?tab=website&range=2026-11&compare=year&device=mobile&country=tha&metrics=ga4.revenue&siteId=1');
  // The month is one of the last 12 only while the test runs near it: read what the server accepts.
  const month = view.lastMonths()[0];
  await get(`?tab=website&range=${month}&compare=year&device=mobile&country=tha&metrics=ga4.revenue&siteId=1`);
  const asked = rig.asked.at(-1);
  assert.deepEqual([asked.range, asked.compare], [{ month }, 'year']);
  assert.ok(asked.queries.every((q) => q.filters.device === 'mobile' && q.filters.country === 'tha' && !q.metrics.includes('ga4.revenue')));

  const count = rig.asked.length;
  for (const bad of ['?range=2020-01', '?range=2026-13', '?range=2026-11-01..2026-11-09', '?range[$ne]=1', '?range=28d&range=7d', '?compare=constructor', '?device=fridge', '?country=TH', '?engine=a%20b', `?tab=${'x'.repeat(61)}`]) {
    assert.deepEqual(codeOf(await get(bad)), [400, 'DASH_BAD_REQUEST'], bad);
  }
  assert.deepEqual(codeOf(await get('?tab=draftpage')), [404, 'tab_not_found']);
  assert.equal(rig.asked.length, count, 'a refused address asks for nothing');
});

test('50 viewers at the same moment are one question to the data service', { timeout: 60000 }, async (t) => {
  const x = await shared('crowd');
  // The answer waits until all 50 have asked, however slow this computer is.
  let allAsked;
  const waiting = new Promise((r) => { allAsked = r; });
  const real = service.publishedData;
  let viewers = 0;
  t.mock.method(service, 'publishedData', (...args) => {
    const answer = real(...args);
    viewers += 1;
    if (viewers === 50) allAsked();
    return answer;
  });
  rig.answerWith(async (c) => {
    await waiting;
    return { results: Object.fromEntries(c.queries.map((q) => [q.id, { status: 'ok', totals: {}, notes: [] }])) };
  });
  const open = (i) => call('GET', P(x.link, '/data?range=90d'), { headers: { 'x-forwarded-for': `203.0.113.${i}` } });
  const all = await Promise.all(Array.from({ length: 50 }, (_, i) => open(i + 1)));
  assert.ok(all.every((r) => r.status === 200 && r.body.results.clicks.status === 'ok'));
  assert.equal(rig.asked.length, 1);
  await open(60);
  assert.equal(rig.asked.length, 2, 'nothing is kept');
});

test('what the owner locked keeps the owner\'s values', async () => {
  const x = await shared('locked', { body: { doc: doc({ defaults: { range: 'last_month', compare: 'none' }, viewer: { dates: false, compare: false, filters: false } }) } });
  const page = await call('GET', P(x.link));
  assert.deepEqual([page.body.ranges, page.body.engines], [['last_month'], []]);
  const r = await call('GET', P(x.link, '/data?range=12m&compare=year&device=mobile'));
  assert.equal(r.status, 200);
  assert.deepEqual([rig.asked[0].range, rig.asked[0].compare, rig.asked[0].queries.some((q) => q.filters)], [{ preset: 'last_month' }, 'none', false]);
});

test('a broken source reads as "back soon" for the client, whatever broke', async () => {
  const x = await shared('calm');
  for (const [inside, outside] of [['needs_reconnect', 'unavailable'], ['quota', 'unavailable'], ['error', 'unavailable'], ['not_linked', 'not_connected'], ['locked', 'not_connected'], ['made_up', 'unavailable'], ['empty', 'empty']]) {
    rig.answerWith((c) => ({ results: Object.fromEntries(c.queries.map((q) => [q.id, { status: inside, notes: ['fine_note', 'Token of sc-domain:x failed'], totals: {} }])) }));
    const r = await call('GET', P(x.link, '/data'));
    assert.equal(r.body.results.clicks.status, outside, inside);
    assert.deepEqual(r.body.results.clicks.notes, ['fine_note']);
  }
});

test('password: asked for, checked, and changed without a new address', async () => {
  const x = await shared('pw', { options: { password: 'blåbær 2026' } });
  assert.equal(x.share.hasPassword, true);
  const get = (headers, rest = '') => call('GET', P(x.link, rest), { headers });
  const asked = await get({});
  assert.deepEqual(codeOf(asked), [401, 'password_required']);
  assert.ok(asked.body.brand.name);
  assert.ok(!asked.raw.includes('Harbor Dental') && !asked.raw.includes('Monthly view'), 'no name before the password');
  assert.deepEqual(codeOf(await get(secret('nope'))), [401, 'wrong_password']);
  assert.equal((await get(secret('blåbær 2026'))).status, 200);
  assert.equal((await get(secret('blåbær 2026'), '/data')).status, 200);
  assert.deepEqual(codeOf(await get({}, '/data')), [401, 'password_required']);
  const meta = await get({}, '/meta');
  assert.equal(meta.status, 200);
  assert.ok(!meta.raw.includes('Harbor Dental'));

  const changed = await call('PATCH', `${x.at}/share`, { token: x.token, body: { password: 'second one' } });
  assert.equal(changed.body.share.url.split('/').pop(), x.link);
  assert.deepEqual(codeOf(await get(secret('blåbær 2026'))), [401, 'wrong_password'], 'the old one ends at once');
  await call('PATCH', `${x.at}/share`, { token: x.token, body: { password: null } });
  assert.equal((await get({})).status, 200);
  const row = await rig.DashboardShare.findOne().lean();
  assert.ok(!JSON.stringify(row).includes(x.link), 'the token is not stored as it is');
});

test('password: 10 wrong tries close it for that visitor, never for the client next door', async () => {
  const x = await shared('pwlimit', { options: { password: 'right one' } });
  const get = (text, ip = '203.0.113.5') => call('GET', P(x.link), { headers: { ...secret(text), 'x-forwarded-for': ip } });
  assert.equal((await get('right one')).status, 200);
  const wrong = await Promise.all(Array.from({ length: 14 }, (_, i) => get(`wrong ${i}`)));
  assert.equal(wrong.filter((r) => r.body.code === 'wrong_password').length, share.MAX_WRONG);
  assert.equal(wrong.filter((r) => r.status === 429 && r.body.code === 'too_many_attempts').length, 4);
  assert.equal((await get('right one')).status, 200, 'the client who already opened it');
  // After a restart, or in another process, the counters are the same ones.
  share._reset();
  assert.deepEqual(codeOf(await get('right one')), [429, 'too_many_attempts']);
  assert.equal((await get('right one', '198.51.100.9')).status, 200, 'another visitor is let in');
  const rows = JSON.stringify(await rig.DashboardCounter.find().lean());
  assert.ok(!/203\.0|198\.51/.test(rows) && !rows.includes(x.link) && !rows.includes(x.d.id), 'no address is stored');
});

test('password: tries from many addresses close the link, and an office that opens it at once is one try', async () => {
  const x = await shared('pwmany', { options: { password: 'right one' } });
  const get = (text, ip) => call('GET', P(x.link), { headers: { ...secret(text), 'x-forwarded-for': ip } });
  const office = await Promise.all(Array.from({ length: 30 }, () => get('right one', '203.0.113.5')));
  assert.ok(office.every((r) => r.status === 200));
  share._reset();
  // One network of IPv6 addresses is one visitor.
  const six = await Promise.all(Array.from({ length: 12 }, (_, i) => get(`six ${i}`, `2001:db8:1:2::${i + 1}`)));
  assert.equal(six.filter((r) => r.body.code === 'wrong_password').length, share.MAX_WRONG);
  const many = await Promise.all(Array.from({ length: 40 }, (_, i) => get(`wrong ${i}`, `198.51.100.${i + 1}`)));
  assert.equal(many.filter((r) => r.body.code === 'wrong_password').length, share.MAX_WRONG_LINK - share.MAX_WRONG);
  assert.equal((await get('right one', '192.0.2.77')).status, 429);
});

test('password: a new one needs 6 characters, a shorter one from before keeps working', async () => {
  const x = await shared('pwshort');
  const put = (password) => call('PATCH', `${x.at}/share`, { token: x.token, body: { password } });
  for (const bad of ['12345', '  abc  ']) assert.deepEqual(codeOf(await put(bad)), [400, 'invalid_password'], bad);
  assert.equal((await put('123456')).status, 200);
  await rig.DashboardShare.updateOne({}, { passwordHash: await require('bcrypt').hash('abcd', 4) });
  assert.equal((await call('GET', P(x.link), { headers: secret('abcd') })).status, 200);
});

test('a visitor picks only real countries and engines of this monitor, and only their picks have a limit', async () => {
  const x = await shared('picks');
  const get = (query) => call('GET', P(x.link, `/data${query}`));
  for (const bad of ['?country=zzz', '?country=qqq', '?engine=gemini', '?engine=made-up']) assert.deepEqual(codeOf(await get(bad)), [400, 'DASH_BAD_REQUEST'], bad);
  assert.equal(rig.asked.length, 0);
  assert.equal((await get('?engine=chatgpt&country=deu')).status, 200);
  assert.equal(rig.asked.at(-1).ctx.gate.key, String((await rig.DashboardShare.findOne().lean())._id));
  assert.equal((await get('?range=90d')).status, 200);
  assert.equal(rig.asked.at(-1).ctx.gate, undefined, 'the owner\'s own view is free');
  await call('POST', `${x.at}/data`, { token: x.token, body: { tabId: 'search', filters: { country: 'deu' } } });
  assert.equal(rig.asked.at(-1).ctx.gate, undefined, 'and so is the agency');
});

test('the budget of a link: a number per minute, the same for every process, and it says when to come back', async () => {
  const limits = require('../src/services/dashboards/limits');
  const { ask } = limits.gateFor('link-1', 'org-1');
  const all = await Promise.all(Array.from({ length: limits.LINK_PER_MINUTE + 5 }, ask));
  // A minute can end in between: then the count starts again.
  assert.ok(all.filter((r) => r === true).length >= limits.LINK_PER_MINUTE);
  assert.ok(all.filter((r) => r !== true).every((r) => r > 0 && r <= 60));
  assert.equal(await limits.gateFor('link-2', 'org-1').ask(), true, 'another link of the agency');
  const real = rig.DashboardCounter.findOneAndUpdate;
  rig.DashboardCounter.findOneAndUpdate = () => { throw new Error('db down'); };
  try {
    assert.equal(await limits.gateFor('link-1', 'org-1').ask(), true, 'a counter that fails hides no number');
  } finally {
    rig.DashboardCounter.findOneAndUpdate = real;
  }
});

test('an answer holds only what the tile draws', () => {
  const totals = { 'gsc.clicks': { value: 9, previous: 12, change: -3, changePct: -25, verdict: 'real' } };
  const series = { dates: ['2026-12-01'], values: { 'gsc.clicks': [9] }, previous: { 'gsc.clicks': [12] } };
  const rows = [{ key: 'a', label: 'a', values: { 'gsc.clicks': 9 }, previous: { 'gsc.clicks': 12 }, change: { 'gsc.clicks': -3 }, meta: { verdict: 'real', position: 3 } }];
  const show = (tile, over = {}) => view.publicAnswer({ generatedAt: 'now', autoMarks: [], results: { t: { status: 'ok', totals, series, rows, notes: [], ...over } } }, [{ id: 't', ...tile }]).results.t;
  const full = show({ type: 'trend' });
  assert.deepEqual([full.totals, full.series, full.rows], [totals, series, rows]);
  const hidden = show({ type: 'kpi', look: { hideDelta: true } });
  assert.deepEqual(hidden.totals['gsc.clicks'], { value: 9, previous: null, change: null, changePct: null });
  assert.deepEqual([hidden.series.previous, hidden.rows], [undefined, [{ key: 'a', label: 'a', values: { 'gsc.clicks': 9 }, meta: { position: 3 } }]]);
  assert.equal(show({ type: 'trend', look: { compare: false } }).series.previous, undefined);
  assert.deepEqual(show({ type: 'table', look: { compare: false } }).rows, [{ key: 'a', label: 'a', values: { 'gsc.clicks': 9 }, meta: { verdict: 'real', position: 3 } }]);
  assert.deepEqual(show({ type: 'changes', look: { hideDelta: true, compare: false } }).rows, rows, 'the time before is the news there');
  const grid = show({ type: 'matrix', look: { compare: false } }, { rows: [{ key: 'q', label: 'q', values: {}, meta: { engines: [{ id: 'chatgpt', state: 'named', before: 'linked' }] } }] });
  assert.deepEqual(grid.rows[0].meta.engines, [{ id: 'chatgpt', state: 'named' }]);

  const row = (key, metric, now, before) => ({ key, label: key, values: { [metric]: now }, previous: { [metric]: before }, meta: { kind: 'page', metric } });
  const parts = {
    gsc: { status: 'ok', notes: [], totals: { 'gsc.clicks': totals['gsc.clicks'], 'gsc.position': { value: 4 } } },
    changes: { status: 'ok', notes: [], rows: [row('Direct', 'ga4.sessions', 90, 10), row('/a', 'gsc.clicks', 5, 50), row('/b', 'gsc.clicks', 80, 20), row('/c', 'gsc.clicks', 70, 20)] },
  };
  const summary = show({ type: 'summary' }, { totals: { ...totals, 'gsc.position': { value: 4 } }, series: undefined, rows: undefined, parts });
  assert.deepEqual([Object.keys(summary.totals), Object.keys(summary.parts), summary.parts.changes.rows.map((r) => r.key)], [['gsc.clicks'], ['changes'], ['/b']]);
});

test('a column that the owner hid in a table reaches neither the link nor a client who signs in', async () => {
  const table = { id: 'pages', type: 'table', x: 0, y: 0, w: 6, h: 6, dimension: 'ga4.landingPage', metrics: ['ga4.revenue', 'ga4.sessions', 'ga4.keyEvents'], look: { columns: ['ga4.keyEvents', 'ga4.sessions'] } };
  const x = await shared('columns', { body: { doc: doc({ tabs: [{ id: 'p', name: 'Pages', tiles: [table] }] }) } });
  const read = (value) => Object.fromEntries(table.metrics.map((m) => [m, value]));
  rig.answerWith(async (c) => ({ results: Object.fromEntries(c.queries.map((q) => [q.id, {
    status: 'ok', currency: 'USD', totals: read({ value: 9, previous: 8, change: 1, changePct: null }), notes: ['ga4_no_revenue', 'ga4_threshold'],
    rows: [{ key: 'a', label: '/a', values: read(5), previous: read(4), change: read(1), meta: { url: 'https://example.com/a', answers: 12, position: 3 } }], rest: { values: read(2) }, truncated: true,
    series: { dates: ['2026-12-01'], values: read([5]), previous: read([4]) },
  }])) }));
  const client = await rig.addMember(x.t, 'client', x.t.wsA);
  const seen = {
    link: [await call('GET', P(x.link)), await call('GET', P(x.link, '/data'))],
    login: [await call('GET', x.at, { token: client.token }), await call('POST', `${x.at}/data`, { token: client.token, body: { tabId: 'p' } })],
  };
  for (const [who, [page, data]] of Object.entries(seen)) {
    assert.deepEqual([page.status, data.status], [200, 200], who);
    assert.doesNotMatch(page.raw + data.raw, /revenue/i, `${who}: not even its name`);
    const shown = (page.body.doc || page.body.dashboard.doc).tabs[0].tiles[0];
    assert.deepEqual([shown.metrics, shown.look.columns], [['ga4.keyEvents', 'ga4.sessions'], undefined], who);
    const { rows: [row], totals, rest, notes } = data.body.results.pages;
    for (const part of [row.values, row.previous, row.change, totals, rest.values]) assert.deepEqual(Object.keys(part), ['ga4.sessions', 'ga4.keyEvents'], who);
    assert.deepEqual([row.meta, notes], [{ url: 'https://example.com/a' }, ['ga4_threshold']], who);
  }
  assert.ok(rig.asked.every((a) => a.queries[0].metrics[0] === 'ga4.revenue'), 'the order of the rows stays the one of the agency');
  const team = await call('POST', `${x.at}/data`, { token: x.token, body: { tabId: 'p' } });
  assert.equal(team.body.results.pages.rows[0].values['ga4.revenue'], 5, 'the team still sees all');
});

test('numbers that come in a moment say when, and only those', () => {
  const show = (status) => view.publicAnswer({ generatedAt: 'now', autoMarks: [], results: { t: { status, retryAfter: 5, notes: [] } } }).results.t;
  assert.deepEqual([show('busy').status, show('busy').retryAfter], ['busy', 5]);
  assert.deepEqual([show('quota').status, show('quota').retryAfter], ['unavailable', undefined]);
});

test('an end date closes the link, a new one opens the same address', async () => {
  const x = await shared('expiry', { options: { expiresIn: 30 } });
  assert.ok(Math.abs(new Date(x.share.expiresAt) - Date.now() - 30 * 864e5) < 60000);
  await rig.DashboardShare.updateOne({}, { validUntil: new Date(Date.now() - 1000) });
  const ended = await call('GET', P(x.link));
  assert.deepEqual(codeOf(ended), [410, 'link_expired']);
  assert.ok(ended.body.brand.name && !ended.raw.includes('Harbor Dental'));
  assert.deepEqual(codeOf(await call('GET', P(x.link, '/data'))), [410, 'link_expired']);
  assert.equal((await call('GET', x.at, { token: x.token })).body.share.state, 'expired');
  const again = await call('POST', `${x.at}/share`, { token: x.token, body: { expiresIn: 90 } });
  assert.deepEqual([again.status, again.body.share.url.split('/').pop()], [200, x.link]);
  assert.equal((await call('GET', P(x.link))).status, 200);
  assert.deepEqual(codeOf(await call('PATCH', `${x.at}/share`, { token: x.token, body: { expiresIn: 7 } })), [400, 'invalid_expiry']);
});

test('off, undo, and a new address that ends the old one for good', async () => {
  const x = await shared('off');
  const off = await call('DELETE', `${x.at}/share`, { token: x.token });
  assert.deepEqual([off.body.share.active, off.body.share.canRestore, off.body.share.url], [false, true, null]);
  assert.deepEqual(codeOf(await call('GET', P(x.link))), [410, 'link_revoked']);
  assert.equal((await call('GET', P(x.link, '/meta'))).status, 404);
  assert.equal((await call('POST', `${x.at}/share/restore`, { token: x.token, body: {} })).status, 200);
  assert.equal((await call('GET', P(x.link))).status, 200);

  const fresh = await call('POST', `${x.at}/share/rotate`, { token: x.token, body: {} });
  const next = fresh.body.share.url.split('/').pop();
  assert.notEqual(next, x.link);
  assert.deepEqual(codeOf(await call('GET', P(x.link))), [410, 'link_revoked']);
  assert.equal((await call('GET', P(next))).status, 200);
  await call('DELETE', `${x.at}/share`, { token: x.token });
  const on = await call('POST', `${x.at}/share`, { token: x.token, body: {} });
  assert.equal(on.body.share.url.split('/').pop(), next, 'the newest address, never the replaced one');
  assert.equal(await rig.DashboardShare.countDocuments({ revokedAt: null }), 1);
});

test('two owners press Share or New address at once: one link', async () => {
  const x = await shared('race');
  await rig.DashboardShare.deleteMany({});
  const post = (rest) => call('POST', `${x.at}/share${rest}`, { token: x.token, body: {} });
  const both = await Promise.all([post(''), post('')]);
  assert.deepEqual(both.map((r) => r.status < 300), [true, true]);
  assert.equal(both[0].body.share.url, both[1].body.share.url);
  await Promise.all([post('/rotate'), post('/rotate')]);
  assert.equal(await rig.DashboardShare.countDocuments({ revokedAt: null }), 1);
});

test('paused: after a downgrade, a lock or a stop of the organization no numbers leave, and the same link comes back', async () => {
  const x = await shared('paused', { plan: 'agency-monthly' });
  await rig.BrandConfig.create({ scopeKey: rig.BrandConfig.scopeKeyFor(x.t.org._id), organizationId: x.t.org._id, productName: 'North Studio', primaryColor: '#123456' });
  rig.forgetPlans();
  const states = {
    'free plan': [() => rig.setPlan(x.t.org, null), () => rig.setPlan(x.t.org, 'agency-monthly')],
    'locked workspace': [() => rig.Workspace.updateOne({ _id: x.t.wsA._id }, { locked: true }), () => rig.Workspace.updateOne({ _id: x.t.wsA._id }, { locked: false })],
    'unpaid client bill': [() => rig.Workspace.updateOne({ _id: x.t.wsA._id }, { clientLocked: true }), () => rig.Workspace.updateOne({ _id: x.t.wsA._id }, { clientLocked: false })],
    'suspended organization': [() => rig.Organization.updateOne({ _id: x.t.org._id }, { lifecycleStatus: 'suspended' }), () => rig.Organization.updateOne({ _id: x.t.org._id }, { lifecycleStatus: 'active' })],
  };
  for (const [name, [stop, back]] of Object.entries(states)) {
    await stop();
    rig.forgetPlans();
    const before = rig.asked.length;
    for (const rest of ['', '/data']) {
      const r = await call('GET', P(x.link, rest));
      assert.deepEqual(codeOf(r), [410, 'dashboard_paused'], name);
      assert.deepEqual([r.body.brand.name, r.body.brand.primaryColor], ['North Studio', '#123456'], name);
      assert.doesNotMatch(r.raw, /suparank|Harbor Dental/i, name);
    }
    assert.equal(rig.asked.length, before);
    await back();
    rig.forgetPlans();
    assert.equal((await call('GET', P(x.link))).status, 200, `${name}: back`);
  }
});

test('the brand: ours only for a plan without white label, never when the lookup fails', async () => {
  const plain = await shared('plain', { plan: 'standard-monthly' });
  assert.equal((await call('GET', P(plain.link))).body.brand.hideAttribution, false);

  const x = await shared('white', { plan: 'agency-monthly' });
  await rig.BrandConfig.create({ scopeKey: rig.BrandConfig.scopeKeyFor(x.t.org._id), organizationId: x.t.org._id, productName: 'North Studio', hideAttribution: true });
  rig.forgetPlans();
  const r = await call('GET', P(x.link));
  assert.deepEqual([r.body.brand.name, r.body.brand.hideAttribution, r.body.brand.isCustom], ['North Studio', true, true]);
  assert.doesNotMatch(r.raw, /suparank/i);

  // An agency plan without a saved name: the organization's own name, not ours.
  await rig.BrandConfig.deleteMany({ organizationId: x.t.org._id });
  rig.forgetPlans();
  const nameless = await call('GET', P(x.link));
  assert.doesNotMatch(JSON.stringify(nameless.body.brand), /suparank/i);

  const real = rig.BrandConfig.findOne;
  rig.BrandConfig.findOne = () => { throw new Error('db down'); };
  rig.forgetPlans();
  try {
    const down = await call('GET', P(x.link));
    assert.equal(down.status, 503);
    assert.doesNotMatch(down.raw, /suparank/i);
  } finally {
    rig.BrandConfig.findOne = real;
  }
});

test('views: one per visitor and half hour, only a number and a time are stored', async () => {
  const x = await shared('views');
  const open = (ip, ua = 'Mozilla/5.0 test') => call('GET', P(x.link), { headers: { 'x-forwarded-for': ip, 'user-agent': ua } });
  await open('198.51.100.7');
  await open('198.51.100.7');
  await open('198.51.100.8');
  await call('GET', P(x.link, '/data'));
  await call('GET', P(x.link, '/meta'));
  await new Promise((r) => setTimeout(r, 100));
  const row = await rig.DashboardShare.findOne().lean();
  assert.equal(row.views, 2);
  assert.doesNotMatch(JSON.stringify(row), /198\.51|Mozilla/);
  const events = JSON.stringify(await rig.ObservationEvent.find({ event: 'dashboard_share_opened' }).lean());
  assert.ok(!/198\.51|Mozilla/.test(events) && !events.includes(x.link));
  assert.equal((await call('GET', W(x.t.wsA), { token: x.token })).body.dashboards[0].share.views, 2);
});

test('a dashboard without its link rows, or a link without its dashboard, is a 404', async () => {
  const x = await shared('orphan');
  await rig.ClientDashboard.deleteMany({});
  assert.equal((await call('GET', P(x.link))).status, 404);
});

test('a link without a published page says so, with the brand and without a name of the client', async () => {
  const x = await shared('unready');
  await rig.ClientDashboard.updateOne({}, { published: null, publishedAt: null });
  for (const rest of ['', '/data']) {
    const r = await call('GET', P(x.link, rest));
    assert.deepEqual(codeOf(r), [410, 'not_published']);
    assert.ok(r.body.brand.name && !r.raw.includes('Harbor Dental') && !r.raw.includes('Monthly view'));
  }
  assert.equal((await call('GET', P(x.link, '/meta'))).status, 404);
});

test('numbers name the version of the page they belong to', async () => {
  const x = await shared('version');
  const page = await call('GET', P(x.link));
  const data = await call('GET', P(x.link, '/data'));
  assert.ok(page.body.updatedAt);
  assert.equal(data.body.version, page.body.updatedAt);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await call('POST', `${x.at}/publish`, { token: x.token, body: {} })).status, 200);
  assert.notEqual((await call('GET', P(x.link, '/data'))).body.version, page.body.updatedAt);
});

test('the flag closes the link too', async () => {
  const x = await shared('flagoff');
  await rig.FeatureFlag.updateOne({ key: 'clientDashboards' }, { enabled: false });
  rig.flagService.clearFlagCache();
  assert.equal((await call('GET', P(x.link))).status, 404);
});
