/**
 * Client Dashboard, signed in, over real HTTP (tests/helpers/dashboardRig.js):
 * flag, roles, plan, sources of the workspace, safe saving, publish, discard,
 * copy, delete and undo, the numbers, and what the role `client` gets.
 *   node --test tests/clientDashboardApi.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const rig = require('./helpers/dashboardRig');
const { call, W, tile, doc } = rig;

before(rig.start, { timeout: 120000 });
after(rig.stop);
beforeEach(rig.reset);

async function make(t, body = {}, ws = t.wsA, token = t.owner.token) {
  const r = await call('POST', W(ws), { token, body: { name: 'Monthly view', clientName: 'Harbor Dental', doc: doc(), ...body } });
  assert.equal(r.status, 201, r.raw);
  return r.body.dashboard;
}

test('create, list and open: the clean draft, a small picture, no numbers', async () => {
  const t = await rig.seedOrg('basic');
  const sources = await rig.addSources(t, t.wsA);
  const d = await make(t, { templateKey: 'overview', sources });
  assert.equal(d.rev, 1);
  assert.equal(d.published, null);
  assert.deepEqual(d.sources, { ...sources, aiVisitSiteId: null, sitemapId: null });

  const list = await call('GET', W(t.wsA), { token: t.owner.token });
  assert.equal(list.status, 200, list.raw);
  assert.deepEqual(list.body.can, { entitled: true, edit: true, share: true });
  const [card] = list.body.dashboards;
  assert.equal(card.status, 'draft');
  assert.deepEqual(card.preview[0], { id: 'clicks', type: 'kpi', x: 0, y: 0, w: 3, h: 3 });
  assert.equal(card.share, null);
  assert.deepEqual(list.body.sources.monitors[0].engines, ['chatgpt', 'perplexity']);
  assert.deepEqual(list.body.sources.suggested, { ...sources, aiVisitSiteId: null, sitemapId: null });
  assert.deepEqual(list.body.sources.states, { gsc: { status: 'ok' } });

  const got = await call('GET', W(t.wsA, `/${d.id}`), { token: t.owner.token });
  assert.equal(got.status, 200, got.raw);
  assert.equal(got.body.dashboard.draft.tabs[0].tiles.length, 2);
  assert.deepEqual(got.body.engines, ['chatgpt', 'perplexity']);
  assert.equal(got.body.share, null);

  const cat = await call('GET', W(t.wsA, '/catalog'), { token: t.owner.token });
  assert.ok(cat.body.metrics['gsc.clicks']);
  assert.equal(rig.asked.length, 0, 'opening a dashboard asks for no numbers');
});

test('without sources in the request the matching ones are chosen', async () => {
  const t = await rig.seedOrg('auto');
  await rig.AiTracker.create({ workspaceId: t.wsA._id, name: 'Other', domain: 'other.example' });
  const { siteId, monitorId } = await rig.addSources(t, t.wsA);
  const d = await make(t);
  assert.equal(d.sources.siteId, siteId);
  assert.equal(d.sources.monitorId, monitorId, 'the monitor of the same website, not the oldest one');
});

test('a name is needed, a wrong document is refused with its place', async () => {
  const t = await rig.seedOrg('bad');
  const post = (body) => call('POST', W(t.wsA), { token: t.owner.token, body });
  assert.deepEqual([(await post({ name: '   ' })).body.code, (await post({})).status], ['DASH_NAME', 400]);
  const r = await post({ name: 'X', doc: doc({ tabs: [{ id: 'a', name: 'A', tiles: [tile('t', { metrics: ['nope'] })] }] }) });
  assert.deepEqual([r.status, r.body.code, r.body.path], [400, 'DASH_INVALID', 'tabs.0.tiles.0.metrics.0']);
  assert.equal(await rig.ClientDashboard.countDocuments(), 0);
});

test('the flag closes everything', async () => {
  const t = await rig.seedOrg('flag');
  await rig.FeatureFlag.updateOne({ key: 'clientDashboards' }, { enabled: false });
  rig.permissions.clearPermissionCache();
  assert.equal((await call('GET', W(t.wsA), { token: t.owner.token })).status, 404);
});

test('roles: editors build, only owner and admin publish and share, viewers look, strangers get nothing', async () => {
  const t = await rig.seedOrg('roles');
  const d = await make(t);
  const other = await rig.seedOrg('other');
  const people = {
    admin: await rig.addMember(t, 'admin'),
    editor: await rig.addMember(t, 'editor'),
    viewer: await rig.addMember(t, 'viewer'),
    client: await rig.addMember(t, 'client', t.wsA),
    stranger: other.owner,
  };
  const routes = {
    list: ['GET', ''],
    create: ['POST', '', { name: 'New' }],
    save: ['PATCH', `/${d.id}`, { rev: 1 }],
    data: ['POST', `/${d.id}/data`, {}],
    preview: ['POST', '/preview-data', { tiles: [] }],
    copy: ['POST', `/${d.id}/duplicate`, {}],
    publish: ['POST', `/${d.id}/publish`, {}],
    share: ['POST', `/${d.id}/share`, {}],
    changeShare: ['PATCH', `/${d.id}/share`, {}],
    unshare: ['DELETE', `/${d.id}/share`],
    rotate: ['POST', `/${d.id}/share/rotate`, {}],
  };
  const expected = {
    admin: { list: 200, create: 201, save: 200, data: 200, preview: 200, copy: 201, publish: 200, share: 201, changeShare: 200, unshare: 200, rotate: 404 },
    editor: { list: 200, create: 201, save: 200, data: 200, preview: 200, copy: 201, publish: 403, share: 403, changeShare: 403, unshare: 403, rotate: 403 },
    viewer: { list: 200, create: 403, save: 403, data: 200, preview: 403, copy: 403, publish: 403, share: 403, changeShare: 403, unshare: 403, rotate: 403 },
    client: { list: 200, create: 403, save: 403, data: 200, preview: 403, copy: 403, publish: 403, share: 403, changeShare: 403, unshare: 403, rotate: 403 },
    stranger: Object.fromEntries(Object.keys(routes).map((k) => [k, 403])),
  };
  for (const [who, person] of Object.entries(people)) {
    const got = {};
    for (const [name, [method, rest, body]] of Object.entries(routes)) {
      got[name] = (await call(method, W(t.wsA, rest), { token: person.token, body })).status;
    }
    assert.deepEqual(got, expected[who], who);
  }
  assert.equal((await call('GET', W(t.wsA))).status, 401);
});

test('a viewer of the team sees the draft but not the address of the link', async () => {
  const t = await rig.seedOrg('viewer');
  const d = await make(t);
  await call('POST', W(t.wsA, `/${d.id}/publish`), { token: t.owner.token, body: {} });
  const made = await call('POST', W(t.wsA, `/${d.id}/share`), { token: t.owner.token, body: {} });
  assert.match(made.body.share.url, /^https:\/\/app\.platform\.test\/r\/live\/[a-f0-9]{64}$/);
  const viewer = await rig.addMember(t, 'viewer');
  const got = await call('GET', W(t.wsA, `/${d.id}`), { token: viewer.token });
  assert.equal(got.status, 200);
  assert.equal(got.body.share.active, true);
  assert.equal('url' in got.body.share, false);
  assert.deepEqual(got.body.can, { entitled: true, edit: false, share: false });
  const unsaved = await call('POST', W(t.wsA, `/${d.id}/data`), { token: viewer.token, body: { tiles: [tile('free', { metrics: ['ga4.revenue'] })] } });
  assert.deepEqual([unsaved.status, unsaved.body.code], [403, 'DASH_FORBIDDEN']);
  const list = await call('GET', W(t.wsA), { token: viewer.token });
  assert.equal(list.body.sources, null);
});

test('saving: a stale window gets 409 with the current state, a save without changes keeps the rev', async () => {
  const t = await rig.seedOrg('conflict');
  const d = await make(t);
  const save = (body) => call('PATCH', W(t.wsA, `/${d.id}`), { token: t.owner.token, body });
  const one = await save({ rev: 1, name: 'First' });
  assert.deepEqual([one.status, one.body.rev], [200, 2]);
  const stale = await save({ rev: 1, name: 'Second' });
  assert.deepEqual([stale.status, stale.body.code, stale.body.current.rev, stale.body.current.name], [409, 'DASH_CONFLICT', 2, 'First']);
  assert.equal((await save({ rev: 2, name: 'First', draft: d.draft })).body.rev, 2);
  assert.equal((await save({ name: 'No rev' })).body.code, 'DASH_REV');
  const lost = await save({ rev: 1, name: 'First' });
  assert.deepEqual([lost.status, lost.body.rev], [200, 2], 'the same save again after its answer was lost');
  assert.equal((await save({ rev: 1 })).body.code, 'DASH_CONFLICT');
  assert.equal((await save({ rev: 1, draft: 'x' })).body.code, 'DASH_CONFLICT');
  // An old window that sends only what did not change must not get the new rev:
  // its next save would write over the layout it never saw.
  assert.equal((await save({ rev: 1, clientName: d.clientName })).body.code, 'DASH_CONFLICT');
  const both = await Promise.all([save({ rev: 2, name: 'A' }), save({ rev: 2, name: 'B' })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], 'two at once: one wins');
  assert.equal((await save({ rev: 3, draft: { tabs: [{ id: 'x', tiles: [tile('a', { w: 40 })] }] } })).body.code, 'DASH_INVALID');
});

test('sources of another workspace or organization are refused, a deleted one reads as none', async () => {
  const t = await rig.seedOrg('src');
  const other = await rig.seedOrg('src2');
  const foreign = await rig.addSources(other, other.wsA, 'other.example');
  const sibling = await rig.addSources(t, t.wsB, 'sibling.example');
  const own = await rig.addSources(t, t.wsA);
  const d = await make(t, { sources: own });
  const save = (sources, rev = 1) => call('PATCH', W(t.wsA, `/${d.id}`), { token: t.owner.token, body: { rev, sources } });
  for (const bad of [{ siteId: foreign.siteId }, { monitorId: sibling.monitorId }, { siteId: 'x' }, { siteId: { $ne: null } }, { sitemapId: own.siteId }, 'x']) {
    const r = await save(bad);
    assert.deepEqual([r.status, r.body.code], [400, 'DASH_SOURCE'], JSON.stringify(bad));
  }
  const p = await call('POST', W(t.wsA, '/preview-data'), { token: t.owner.token, body: { sources: { siteId: foreign.siteId }, tiles: [tile('a')] } });
  assert.equal(p.body.code, 'DASH_SOURCE');
  assert.equal((await save({ siteId: null })).body.rev, 2);
  assert.equal((await save({ siteId: own.siteId }, 2)).body.rev, 3);

  await rig.Site.deleteOne({ _id: own.siteId });
  await call('POST', W(t.wsA, `/${d.id}/data`), { token: t.owner.token, body: {} });
  assert.equal(rig.asked.at(-1).ctx.siteId, null);
  assert.equal(rig.asked.at(-1).ctx.monitorId, own.monitorId);
});

test('a deleted source does not stop the editor: its name, its numbers, saving and a copy', async () => {
  const t = await rig.seedOrg('gone');
  const token = t.owner.token;
  const own = await rig.addSources(t, t.wsA);
  const second = await rig.addSources(t, t.wsA, 'second.example');
  const d = await make(t, { sources: own });
  const at = W(t.wsA, `/${d.id}`);
  assert.deepEqual((await call('GET', at, { token })).body.gone, []);
  await rig.AiTracker.deleteOne({ _id: own.monitorId });
  assert.deepEqual((await call('GET', at, { token })).body.gone, ['monitorId']);

  const sources = { ...d.sources, siteId: second.siteId };
  const seen = await call('POST', W(t.wsA, '/preview-data'), { token, body: { sources, tiles: [tile('a')] } });
  assert.deepEqual([seen.status, seen.body.results.a.status], [200, 'ok'], seen.raw);
  assert.deepEqual([rig.asked.at(-1).ctx.siteId, rig.asked.at(-1).ctx.monitorId], [second.siteId, null]);

  const saved = await call('PATCH', at, { token, body: { rev: 1, sources } });
  assert.deepEqual([saved.status, saved.body.rev], [200, 2], saved.raw);
  const copy = await call('POST', W(t.wsA), { token, body: { name: 'Mine', sources, doc: doc() } });
  assert.deepEqual([copy.status, copy.body.dashboard.sources.siteId, copy.body.dashboard.sources.monitorId], [201, second.siteId, null], copy.raw);

  // Choosing another one or none ends it.
  assert.equal((await call('PATCH', at, { token, body: { rev: 2, sources: { monitorId: second.monitorId } } })).status, 200);
  assert.deepEqual((await call('GET', at, { token })).body.gone, []);
});

test('the sources of another website of the workspace can be asked for', async () => {
  const t = await rig.seedOrg('two');
  const token = t.owner.token;
  const first = await rig.addSources(t, t.wsA);
  const second = await rig.addSources(t, t.wsA, 'second.example');
  const none = String((await rig.Site.create({ workspaceId: t.wsA._id, organizationId: t.org._id, url: 'https://third.example/', label: 'third' }))._id);
  const list = async (q) => (await call('GET', `${W(t.wsA)}${q}`, { token })).body.sources.suggested;
  assert.equal((await list('')).siteId, first.siteId);
  assert.deepEqual([(await list(`?site=${second.siteId}`)).siteId, (await list(`?site=${second.siteId}`)).monitorId], [second.siteId, second.monitorId]);
  assert.deepEqual([(await list(`?site=${none}`)).siteId, (await list(`?site=${none}`)).monitorId], [none, null], 'never the monitor of another website');
  const other = await rig.seedOrg('two2');
  const foreign = await rig.addSources(other, other.wsA, 'other.example');
  assert.equal((await list(`?site=${foreign.siteId}`)).siteId, first.siteId);
});

test('a dashboard is reached only through its own workspace', async () => {
  const t = await rig.seedOrg('scope');
  const other = await rig.seedOrg('scope2');
  const d = await make(t);
  for (const [ws, token] of [[t.wsB, t.owner.token], [other.wsA, other.owner.token]]) {
    for (const [method, rest, body] of [['GET', ''], ['PATCH', '', { rev: 1, name: 'x' }], ['DELETE', ''], ['POST', '/data', {}], ['POST', '/publish', {}], ['POST', '/share', {}], ['POST', '/duplicate', {}], ['POST', '/restore', {}]]) {
      const r = await call(method, W(ws, `/${d.id}${rest}`), { token, body });
      assert.deepEqual([r.status, r.body.code], [404, 'DASH_NOT_FOUND'], `${method} ${rest}`);
    }
  }
  assert.equal((await call('GET', W(t.wsA, '/not-an-id'), { token: t.owner.token })).status, 400);
  assert.equal((await rig.ClientDashboard.findById(d.id)).name, 'Monthly view');
});

test('publish and discard: the client state is a copy, and a draft change marks the card', async () => {
  const t = await rig.seedOrg('pub');
  const d = await make(t);
  const at = W(t.wsA, `/${d.id}`);
  const token = t.owner.token;
  assert.equal((await call('POST', `${at}/discard`, { token, body: {} })).body.code, 'DASH_NOT_PUBLISHED');
  assert.equal((await call('POST', `${at}/share`, { token, body: {} })).body.code, 'DASH_NOT_PUBLISHED');
  assert.equal((await call('POST', `${at}/publish`, { token, body: { rev: 9 } })).body.code, 'DASH_CONFLICT');
  assert.equal((await call('POST', `${at}/publish`, { token, body: { rev: 1 } })).status, 200);
  const status = async () => (await call('GET', W(t.wsA), { token })).body.dashboards[0].status;
  assert.equal(await status(), 'live');
  const changed = await call('PATCH', at, { token, body: { rev: 1, name: 'New name', draft: doc({ defaults: { range: '90d', compare: 'year' } }) } });
  assert.deepEqual([changed.body.rev, changed.body.changed], [2, true]);
  assert.equal(await status(), 'changed');
  // A page that did not see the newest change must not throw it away.
  const old = await call('POST', `${at}/discard`, { token, body: { rev: 1 } });
  assert.deepEqual([old.status, old.body.code, old.body.current.name], [409, 'DASH_CONFLICT', 'New name']);
  const back = await call('POST', `${at}/discard`, { token, body: { rev: 2 } });
  assert.deepEqual([back.body.dashboard.name, back.body.dashboard.draft.defaults.range, back.body.dashboard.rev, back.body.dashboard.changed], ['Monthly view', '28d', 3, false]);
  assert.equal(await status(), 'live');

  const empty = await make(t, { doc: { tabs: [{ id: 'a', name: 'A', tiles: [] }] } });
  assert.equal((await call('POST', W(t.wsA, `/${empty.id}/publish`), { token, body: {} })).body.code, 'DASH_EMPTY');
});

test('numbers: only what the tiles need, from the stored sources, with free dates for the team', async () => {
  const t = await rig.seedOrg('data');
  const sources = await rig.addSources(t, t.wsA);
  const d = await make(t, { sources });
  const token = t.owner.token;
  const data = (body) => call('POST', W(t.wsA, `/${d.id}/data`), { token, body });

  const first = await data({ tabId: 'search' });
  assert.equal(first.status, 200, first.raw);
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(first.body.results).sort(), ['clicks', 'line']);
  assert.equal(first.body.results.clicks.totals['gsc.clicks'].value, 7);
  assert.deepEqual(first.body.results.clicks.series.values['gsc.clicks'], [7]);
  assert.deepEqual(first.body.autoMarks, [{ date: '2026-11-09', text: 'Row', link: 'https://example.com/a' }]);
  assert.deepEqual(rig.asked[0].ctx, { orgId: String(t.org._id), workspaceId: String(t.wsA._id), ...sources, aiVisitSiteId: null, sitemapId: null, audience: 'agency' });
  assert.deepEqual([rig.asked[0].range, rig.asked[0].compare], [{ preset: '28d' }, 'previous']);

  await data({ tabId: 'website', range: { start: '2026-10-05', end: '2026-10-19' }, compare: 'year', filters: { device: 'mobile' } });
  assert.deepEqual([rig.asked.at(-1).range, rig.asked.at(-1).compare], [{ start: '2026-10-05', end: '2026-10-19' }, 'year']);
  assert.deepEqual(rig.asked.at(-1).queries[0].filters, { device: 'mobile' });

  const unsaved = await data({ tiles: [tile('new', { metrics: ['ga4.sessions'], look: { spark: false } })] });
  assert.deepEqual(Object.keys(unsaved.body.results), ['new']);

  for (const [body, code] of [
    [{ tabId: 'gone' }, 'tab_not_found'],
    [{ range: { preset: 'forever' } }, 'DASH_BAD_RANGE'],
    [{ range: { start: '2026-11-10', end: '2026-11-01' } }, 'DASH_BAD_RANGE'],
    [{ range: { start: '2026-02-30', end: '2026-03-01' } }, 'DASH_BAD_RANGE'],
    [{ compare: 'constructor' }, 'DASH_BAD_RANGE'],
    [{ filters: { country: 'Thailand' } }, 'DASH_INVALID'],
    [{ tiles: 'x' }, 'DASH_INVALID'],
  ]) assert.equal((await data(body)).body.code, code, JSON.stringify(body));
});

test('one broken call does not break the page', async () => {
  const t = await rig.seedOrg('broken');
  const d = await make(t, { doc: doc({ tabs: [{ id: 'a', name: 'A', tiles: [tile('one'), tile('two', { x: 3, range: '7d' })] }] }) });
  rig.answerWith((c) => {
    if (c.range.preset === '7d') throw new Error('boom');
    return { generatedAt: 'now', results: Object.fromEntries(c.queries.map((q) => [q.id, { status: 'ok', totals: {}, notes: [] }])) };
  });
  const r = await call('POST', W(t.wsA, `/${d.id}/data`), { token: t.owner.token, body: {} });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.results.one.status, r.body.results.two.status], ['ok', 'error']);
  assert.doesNotMatch(r.raw, /boom/);
});

test('a copy is never published, and in another workspace it leaves the client behind', async () => {
  const t = await rig.seedOrg('copy');
  const logo = 'L'.repeat(32);
  const sources = await rig.addSources(t, t.wsA);
  const there = await rig.addSources(t, t.wsB, 'second.example');
  const d = await make(t, { sources, doc: doc({ theme: { logo: 'both', clientLogo: logo }, marks: [{ id: 'm', date: '2026-11-01', text: 'Launch' }] }) });
  const token = t.owner.token;
  await call('POST', W(t.wsA, `/${d.id}/publish`), { token, body: {} });
  const near = (await call('POST', W(t.wsA, `/${d.id}/duplicate`), { token, body: {} })).body.dashboard;
  assert.deepEqual([near.name, near.published, near.draft.theme.clientLogo, near.sources.siteId], ['Monthly view (copy)', null, logo, sources.siteId]);

  const far = await call('POST', W(t.wsA, `/${d.id}/duplicate`), { token, body: { name: 'For B', workspaceNumber: t.wsB.workspaceNumber } });
  assert.equal(far.status, 201, far.raw);
  assert.deepEqual([far.body.dashboard.name, far.body.dashboard.clientName, far.body.dashboard.sources.siteId, far.body.dashboard.draft.theme, far.body.dashboard.draft.marks],
    ['For B', 'Client B', there.siteId, { accent: null, logo: 'agency', header: 'plain' }, []]);
  assert.equal((await call('GET', W(t.wsB), { token })).body.dashboards.length, 1);
  assert.deepEqual(far.body.check, []);

  // Notes and goals were agreed with the first client. Texts go along and are listed.
  const own = await make(t, { clientName: 'Harbor Shoes', doc: doc({ tabs: [{ id: 'p', name: 'Harbor shoes in short', tiles: [
    tile('a', { title: 'Clicks of Harbor Shoes', note: 'They asked for this in May.' }),
    tile('b', { x: 3, title: 'Clicks' }),
    tile('c', { x: 6, type: 'goal', goal: { value: 900 } }),
    { id: 'd', type: 'text', x: 0, y: 3, w: 6, h: 3, text: 'We **finished** the [new shop](https://example.com/shop).' },
  ] }] }) });
  const moved = await call('POST', W(t.wsA, `/${own.id}/duplicate`), { token, body: { workspaceNumber: t.wsB.workspaceNumber } });
  const [a, b, c, text] = moved.body.dashboard.draft.tabs[0].tiles;
  assert.deepEqual([a.note, b.title, c.goal, text.text], [undefined, 'Clicks', undefined, 'We **finished** the [new shop](https://example.com/shop).']);
  assert.deepEqual(moved.body.check.map((x) => [x.kind, x.text]), [['page', 'Harbor shoes in short'], ['title', 'Clicks of Harbor Shoes'], ['text', 'We finished the new shop.']]);
  const same = await call('POST', W(t.wsA, `/${own.id}/duplicate`), { token, body: {} });
  assert.deepEqual([same.body.dashboard.draft.tabs[0].tiles[0].note, same.body.dashboard.draft.tabs[0].tiles[2].goal, same.body.check], ['They asked for this in May.', { value: 900 }, []]);

  const other = await rig.seedOrg('copy2');
  const editorOfA = await rig.addMember(t, 'editor', t.wsA);
  for (const [who, number] of [[token, other.wsA.workspaceNumber], [token, 999999], [editorOfA.token, t.wsB.workspaceNumber], [token, '12'], [token, { $gt: 0 }]]) {
    const r = await call('POST', W(t.wsA, `/${d.id}/duplicate`), { token: who, body: { workspaceNumber: number } });
    assert.deepEqual([r.status, r.body.code], [404, 'WORKSPACE_NOT_FOUND'], String(number));
  }
});

test('delete and undo: the link closes at once and comes back at the same address', async () => {
  const t = await rig.seedOrg('del');
  const d = await make(t);
  const token = t.owner.token;
  const at = W(t.wsA, `/${d.id}`);
  await call('POST', `${at}/publish`, { token, body: {} });
  const { url } = (await call('POST', `${at}/share`, { token, body: {} })).body.share;
  const link = rig.P(url.split('/').pop());
  assert.equal((await call('GET', link)).status, 200);

  const gone = await call('DELETE', at, { token });
  assert.equal(gone.body.deleted, true);
  assert.deepEqual([(await call('GET', at, { token })).status, (await call('GET', W(t.wsA), { token })).body.dashboards.length], [404, 0]);
  assert.deepEqual([(await call('GET', link)).status, (await call('GET', link)).body.code], [410, 'link_revoked']);
  const row = await rig.ClientDashboard.findById(d.id).lean();
  assert.ok(row.purgeAt > new Date(Date.now() + 23 * 3600e3), 'kept for a day');

  const back = await call('POST', `${at}/restore`, { token, body: {} });
  assert.equal(back.status, 200, back.raw);
  assert.equal((await call('GET', link)).status, 200);
  assert.equal((await rig.ClientDashboard.findById(d.id).lean()).purgeAt, undefined);
  assert.equal((await call('POST', `${at}/restore`, { token, body: {} })).status, 404);
});

test('a link that was off before the delete stays off after the undo', async () => {
  const t = await rig.seedOrg('del2');
  const d = await make(t);
  const token = t.owner.token;
  const at = W(t.wsA, `/${d.id}`);
  await call('POST', `${at}/publish`, { token, body: {} });
  await call('POST', `${at}/share`, { token, body: {} });
  await call('DELETE', `${at}/share`, { token });
  await call('DELETE', at, { token });
  await call('POST', `${at}/restore`, { token, body: {} });
  assert.equal((await call('GET', at, { token })).body.share.active, false);
});

test('Free: list, open, delete, undo and turning a link off work; everything else asks for a plan', async () => {
  const t = await rig.seedOrg('free');
  const d = await make(t);
  const token = t.owner.token;
  const at = W(t.wsA, `/${d.id}`);
  await call('POST', `${at}/publish`, { token, body: {} });
  await call('POST', `${at}/share`, { token, body: {} });
  await rig.setPlan(t.org, null);

  const list = await call('GET', W(t.wsA), { token });
  assert.deepEqual([list.status, list.body.can.entitled, list.body.dashboards[0].status], [200, false, 'paused']);
  assert.equal((await call('GET', at, { token })).status, 200);
  for (const [method, rest, body] of [
    ['POST', '', { name: 'x' }], ['POST', '/preview-data', { tiles: [] }], ['PATCH', `/${d.id}`, { rev: 1 }], ['POST', `/${d.id}/data`, {}],
    ['POST', `/${d.id}/publish`, {}], ['POST', `/${d.id}/discard`, {}], ['POST', `/${d.id}/duplicate`, {}],
    ['POST', `/${d.id}/share`, {}], ['PATCH', `/${d.id}/share`, {}], ['POST', `/${d.id}/share/rotate`, {}], ['POST', `/${d.id}/share/restore`, {}],
  ]) {
    const r = await call(method, W(t.wsA, rest), { token, body });
    assert.deepEqual([r.status, r.body.code], [403, 'UPGRADE_REQUIRED'], `${method} ${rest}`);
  }
  assert.equal(rig.asked.length, 0);
  assert.equal((await call('DELETE', `${at}/share`, { token })).status, 200);
  assert.equal((await call('DELETE', at, { token })).status, 200);
  assert.equal((await call('POST', `${at}/restore`, { token, body: {} })).status, 200);

  await rig.subscribe(t.org, 'standard-monthly', 'trialing');
  rig.forgetPlans();
  assert.equal((await call('PATCH', at, { token, body: { rev: 1, name: 'Back' } })).status, 200, 'a trial is paid');
});

test('a plan that cannot be read is not "upgrade"', async () => {
  const t = await rig.seedOrg('planerr');
  const tierService = require('../src/services/tierService');
  const real = tierService.getOrgTierConfig;
  tierService.getOrgTierConfig = async () => { throw new Error('db'); };
  try {
    const r = await call('POST', W(t.wsA), { token: t.owner.token, body: { name: 'x' } });
    assert.deepEqual([r.status, r.body.code], [503, 'TRY_AGAIN']);
  } finally {
    tierService.getOrgTierConfig = real;
  }
});

test('50 dashboards are the limit of a workspace, deleted ones do not count', async () => {
  const t = await rig.seedOrg('cap');
  const row = { workspaceId: t.wsA._id, organizationId: t.org._id, name: 'x', draft: doc() };
  await rig.ClientDashboard.insertMany([...Array.from({ length: 49 }, () => row), { ...row, deletedAt: new Date(), purgeAt: new Date(Date.now() + 1e6) }]);
  await make(t);
  const r = await call('POST', W(t.wsA), { token: t.owner.token, body: { name: 'One more' } });
  assert.deepEqual([r.status, r.body.code], [409, 'DASH_LIMIT']);
});

test('the role client: published dashboards only, in the form of the client link', async () => {
  const t = await rig.seedOrg('client');
  const sources = await rig.addSources(t, t.wsA);
  const shown = await make(t, { sources, doc: doc({ viewer: { dates: true, compare: false, filters: false } }) });
  const hidden = await make(t, { name: 'Secret draft' });
  const token = t.owner.token;
  await call('POST', W(t.wsA, `/${shown.id}/publish`), { token, body: {} });
  await call('PATCH', W(t.wsA, `/${shown.id}`), { token, body: { rev: 1, name: 'Internal working title' } });
  const client = await rig.addMember(t, 'client', t.wsA);
  const as = (method, rest, body) => call(method, W(t.wsA, rest), { token: client.token, body });

  const list = await as('GET', '');
  assert.deepEqual(list.body.dashboards.map((x) => x.name), ['Monthly view']);
  assert.equal(list.body.sources, null);
  assert.deepEqual(list.body.can, { entitled: true, edit: false, share: false });

  const got = await as('GET', `/${shown.id}`);
  assert.equal(got.status, 200, got.raw);
  assert.equal(got.body.dashboard.doc.tabs.length, 2);
  for (const secret of ['Internal working title', '"draft"', '"sources"', 'siteId', '"rev"', sources.siteId]) assert.ok(!got.raw.includes(secret), secret);
  assert.equal((await as('GET', `/${hidden.id}`)).status, 404);
  assert.equal((await as('POST', `/${hidden.id}/data`, {})).status, 404);

  const data = await as('POST', `/${shown.id}/data`, { tabId: 'search', range: { start: '2026-11-01', end: '2026-11-07' }, compare: 'year', filters: { device: 'mobile' }, tiles: [tile('x', { metrics: ['ga4.revenue'] })] });
  assert.equal(data.status, 200, data.raw);
  const asked = rig.asked.at(-1);
  assert.deepEqual([asked.ctx.audience, asked.range, asked.compare], ['client', { start: '2026-11-01', end: '2026-11-07' }, 'previous'], 'free dates yes, a locked comparison no');
  assert.ok(asked.queries.every((q) => !q.filters && !q.metrics.includes('ga4.revenue')));
  assert.doesNotMatch(data.raw, /secret/);

  await rig.setPlan(t.org, null);
  assert.deepEqual([(await as('GET', `/${shown.id}`)).status, (await as('GET', `/${shown.id}`)).body.code], [410, 'dashboard_paused']);
});

test('the activity log names the action and never holds a secret', async () => {
  const t = await rig.seedOrg('audit');
  const d = await make(t);
  const token = t.owner.token;
  const at = W(t.wsA, `/${d.id}`);
  await call('PATCH', at, { token, body: { rev: 1, name: 'B' } });
  await call('POST', `${at}/publish`, { token, body: {} });
  const { url } = (await call('POST', `${at}/share`, { token, body: { password: 'open sesame' } })).body.share;
  await call('DELETE', `${at}/share`, { token });
  await call('POST', `${at}/share/restore`, { token, body: {} });
  await call('DELETE', at, { token });
  await new Promise((r) => setTimeout(r, 100));
  const rows = await rig.AuditLog.find({ organizationId: t.org._id }).lean();
  assert.deepEqual(rows.map((r) => r.action).sort(), ['create', 'delete', 'publish', 'share', 'share_restored', 'share_revoked', 'update'].map((a) => `dashboard.${a}`));
  const text = JSON.stringify(rows);
  assert.ok(!text.includes('open sesame') && !text.includes(url.split('/').pop()));
});
