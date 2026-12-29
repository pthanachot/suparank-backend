/**
 * The settings of the dashboard e-mail over real HTTP: rights, plan, the
 * version guard, people and their limits, preview, the test e-mail, and what
 * happens to all of it on export, move and deletion.
 *   node --test tests/dashboardMailApi.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const rig = require('./helpers/dashboardRig');
const { call, W, tile } = rig;
const DashboardSchedule = require('../src/models/DashboardSchedule');
const DashboardMail = require('../src/models/DashboardMail');
const emailService = require('../src/utils/emailService');
const reportEmailService = require('../src/services/reportEmailService');

const realSend = emailService.sendEmail;
let out = [];
let sender = null;

before(async () => {
  await rig.start();
  await Promise.all([DashboardSchedule.init(), DashboardMail.init(), rig.DashboardCounter.init()]);
}, { timeout: 120000 });
after(async () => {
  emailService.sendEmail = realSend;
  await rig.stop();
});
beforeEach(async () => {
  await rig.reset();
  out = [];
  sender = null;
  emailService.sendEmail = async (options) => {
    if (sender) await sender(options);
    out.push(options);
    return { messageId: '<m@test>' };
  };
});

const codeOf = (r) => [r.status, r.body && r.body.code];

async function board(tag, { publish = true, link = true, plan } = {}) {
  const t = await rig.seedOrg(tag, plan);
  const sources = await rig.addSources(t, t.wsA);
  const token = t.owner.token;
  const made = await call('POST', W(t.wsA), { token, body: { name: 'Monthly view', clientName: 'Harbor Dental', sources, doc: { v: 1, tabs: [{ id: 'a', name: 'Search', tiles: [tile('clicks')] }] } } });
  const { id } = made.body.dashboard;
  const at = W(t.wsA, `/${id}`);
  if (publish) await call('POST', `${at}/publish`, { token, body: {} });
  if (link) await call('POST', `${at}/share`, { token, body: {} });
  const mail = (method, rest = '', body = undefined, as = token) => call(method, `${at}/mail${rest}`, { token: as, body });
  return { t, id, at, token, mail };
}

test('off at first, with the defaults and what to repair', async () => {
  const x = await board('first', { publish: false, link: false });
  const r = await x.mail('GET');
  assert.equal(r.status, 200, r.raw);
  assert.deepEqual(r.body.mail, {
    on: false, every: 'month', day: 5, weekday: 1, hourUtc: 13, version: 0, people: [], maxPeople: 10, next: null, history: [],
    blocked: [
      { code: 'not_published', text: 'The dashboard is not published.' },
      { code: 'link_off', text: 'The client link is off.' },
      { code: 'no_people', text: 'Nobody is on the list.' },
    ],
  });
  assert.equal(await DashboardSchedule.countDocuments({}), 0, 'looking writes nothing');
});

test('turn on, change, and the version guard', async () => {
  const x = await board('save');
  const on = await x.mail('PATCH', '', { version: 0, on: true, day: 10, hourUtc: 6 });
  assert.equal(on.status, 200, on.raw);
  const m = on.body.mail;
  assert.deepEqual([m.on, m.day, m.hourUtc, m.version], [true, 10, 6, 1]);
  assert.match(m.next.sendAt, /-10T06:00:00\.000Z$/);
  assert.ok(new Date(m.next.sendAt) > new Date());
  assert.match(m.next.label, /^[A-Z][a-z]+ \d{4}$/);
  assert.ok(Date.now() - (await DashboardSchedule.findOne({ dashboardId: x.id }).lean()).activeFrom < 60000);

  const old = await x.mail('PATCH', '', { version: 0, day: 12 });
  assert.deepEqual(codeOf(old), [409, 'version_conflict']);
  assert.deepEqual([old.body.current.version, old.body.current.day], [1, 10]);
  for (const bad of [{ day: 29 }, { weekday: 9 }, { hourUtc: '6' }, { every: 'day' }, { on: 'yes' }]) {
    assert.deepEqual(codeOf(await x.mail('PATCH', '', { version: 1, ...bad })), [400, 'invalid_schedule'], JSON.stringify(bad));
  }
  assert.deepEqual(codeOf(await x.mail('PATCH', '', { on: true })), [400, 'version_missing']);

  const both = await Promise.all([x.mail('PATCH', '', { version: 1, every: 'week' }), x.mail('PATCH', '', { version: 1, day: 20 })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
});

test('the list says which dashboards have it on, only to people who may share', async () => {
  const x = await board('list');
  const editor = await rig.addMember(x.t, 'editor');
  const seen = async (token) => (await call('GET', W(x.t.wsA), { token })).body.dashboards.map((d) => d.mail);
  assert.deepEqual(await seen(x.token), [undefined]);
  await x.mail('PATCH', '', { version: 0, on: true });
  assert.deepEqual([await seen(x.token), await seen(editor.token)], [[true], [undefined]]);
  await x.mail('PATCH', '', { version: 1, on: false });
  assert.deepEqual(await seen(x.token), [undefined]);
});

test('people: consent, doubles, ten at most, unsubscribed, remove', async () => {
  const x = await board('people');
  const add = (email, more = {}) => x.mail('POST', '/people', { email, name: 'Ann', consent: true, ...more });
  const first = await add('  Ann@Client.TEST ');
  assert.equal(first.status, 201, first.raw);
  assert.deepEqual(first.body.mail.people.map((p) => [p.email, p.name, p.unsubscribed]), [['ann@client.test', 'Ann', false]]);
  const kept = (await DashboardSchedule.findOne({ dashboardId: x.id }).lean()).people[0];
  assert.equal(String(kept.addedBy), String(x.t.owner.user._id));
  assert.ok(kept.consentAt instanceof Date);

  assert.deepEqual(codeOf(await add('ann@client.test')), [409, 'already_added']);
  assert.deepEqual(codeOf(await add('not an address')), [400, 'invalid_email']);
  assert.deepEqual(codeOf(await add({ $ne: null })), [400, 'invalid_email']);
  assert.deepEqual(codeOf(await add('b@client.test', { consent: 'yes' })), [400, 'consent_required']);
  await reportEmailService.suppress({ workspaceId: x.t.wsA._id, email: 'gone@client.test' });
  assert.deepEqual(codeOf(await add('gone@client.test')), [409, 'unsubscribed']);

  const many = await Promise.all(Array.from({ length: 14 }, (_, i) => add(`p${i}@client.test`)));
  assert.equal(many.filter((r) => r.status === 201).length, 9);
  assert.deepEqual([...new Set(many.filter((r) => r.status !== 201).map((r) => r.body.code))], ['people_limit']);

  await reportEmailService.suppress({ workspaceId: x.t.wsA._id, email: 'ann@client.test' });
  const seen = (await x.mail('GET')).body.mail.people;
  assert.equal(seen.length, 10);
  assert.equal(seen[0].unsubscribed, true);
  const less = await x.mail('DELETE', `/people/${seen[0].id}`);
  assert.deepEqual([less.status, less.body.mail.people.length], [200, 9]);
  assert.equal((await x.mail('DELETE', '/people/nonsense')).body.mail.people.length, 9);
});

test('rights: the people who may share, in their own workspace', async () => {
  const x = await board('rights');
  const admin = await rig.addMember(x.t, 'admin');
  assert.equal((await x.mail('GET', '', undefined, admin.token)).status, 200);
  for (const role of ['editor', 'viewer', 'client']) {
    const m = await rig.addMember(x.t, role, x.t.wsA);
    for (const [method, rest, body] of [['GET', ''], ['PATCH', '', { version: 0, on: true }], ['POST', '/people', { email: 'a@b.co', consent: true }], ['POST', '/test', {}], ['POST', '/preview', {}], ['DELETE', '/people/x']]) {
      assert.equal((await x.mail(method, rest, body, m.token)).status, 403, `${role} ${method} ${rest}`);
    }
  }
  assert.equal((await call('GET', `${x.at}/mail`)).status, 401);
  const other = await rig.seedOrg('other');
  assert.equal((await call('GET', W(other.wsA, `/${x.id}/mail`), { token: other.owner.token })).status, 404, 'not through another workspace');
  assert.equal((await call('POST', W(x.t.wsB, `/${x.id}/mail/people`), { token: x.token, body: { email: 'a@b.co', consent: true } })).status, 404);
  assert.equal(await DashboardSchedule.countDocuments({}), 0);
});

test('after a downgrade: look, turn off and remove people', async () => {
  const x = await board('down');
  await x.mail('PATCH', '', { version: 0, on: true });
  const { people } = (await x.mail('POST', '/people', { email: 'ann@client.test', consent: true })).body.mail;
  await rig.setPlan(x.t.org, null);
  assert.deepEqual((await x.mail('GET')).body.mail.blocked.map((b) => b.code), ['not_paid']);
  for (const [method, rest, body] of [['PATCH', '', { version: 1, day: 9 }], ['PATCH', '', { version: 1, on: true }], ['POST', '/people', { email: 'b@client.test', consent: true }], ['POST', '/test', {}], ['POST', '/preview', {}]]) {
    assert.deepEqual(codeOf(await x.mail(method, rest, body)), [403, 'UPGRADE_REQUIRED'], `${method} ${rest}`);
  }
  assert.equal((await x.mail('DELETE', `/people/${people[0].id}`)).status, 200);
  const off = await x.mail('PATCH', '', { version: 1, on: false });
  assert.deepEqual([off.status, off.body.mail.on], [200, false]);
});

test('preview: the real e-mail, before there is a link', async () => {
  const x = await board('see', { link: false });
  const month = await x.mail('POST', '/preview', {});
  assert.equal(month.status, 200, month.raw);
  assert.deepEqual(Object.keys(month.body.preview).sort(), ['every', 'html', 'label', 'period', 'subject', 'text']);
  assert.equal(month.body.preview.subject, `Harbor Dental: ${month.body.preview.label} in numbers`);
  assert.match(month.body.preview.html, /<!DOCTYPE html>/);
  assert.equal((await x.mail('POST', '/preview', { every: 'week' })).body.preview.subject, 'Harbor Dental: last 7 days in numbers');
  assert.deepEqual(codeOf(await x.mail('POST', '/preview', { every: 'year' })), [400, 'invalid_schedule']);

  const draft = await board('draft', { publish: false, link: false });
  assert.deepEqual(codeOf(await draft.mail('POST', '/preview', {})), [409, 'not_published']);
  rig.answerWith((c) => ({ generatedAt: 'now', results: Object.fromEntries(c.queries.map((q) => [q.id, { status: 'not_connected', notes: [] }])) }));
  assert.deepEqual(codeOf(await x.mail('POST', '/preview', { every: 'week' })), [409, 'no_data']);
  assert.equal(out.length, 0);
});

test('a test: only to me, marked, five in an hour', async () => {
  const x = await board('test');
  await x.mail('POST', '/people', { email: 'ann@client.test', consent: true });
  const r = await x.mail('POST', '/test', { every: 'week', to: 'somebody@else.test', email: 'somebody@else.test' });
  assert.equal(r.status, 200, r.raw);
  assert.deepEqual(r.body, { sentTo: x.t.owner.user.email, left: 4 });
  assert.deepEqual(out.map((m) => m.to), [x.t.owner.user.email]);
  assert.equal(out[0].subject, 'Test: Harbor Dental: last 7 days in numbers');
  assert.equal(out[0].headers, undefined);
  assert.doesNotMatch(out[0].html, /unsubscribe\//);
  for (let i = 0; i < 4; i += 1) assert.equal((await x.mail('POST', '/test', {})).status, 200);
  const sixth = await x.mail('POST', '/test', {});
  assert.deepEqual(codeOf(sixth), [429, 'test_limit']);
  assert.ok(Number(sixth.headers['retry-after']) > 0);
  assert.equal(out.length, 5);
  assert.equal(await DashboardMail.countDocuments({}), 0, 'a test is no e-mail of a period');
});

test('a test that cannot go out says why', async () => {
  const x = await board('no', { link: false });
  assert.deepEqual(codeOf(await x.mail('POST', '/test', {})), [409, 'link_off']);
  await call('POST', `${x.at}/share`, { token: x.token, body: {} });
  sender = async () => { throw new Error('550 secret.mail.host'); };
  const r = await x.mail('POST', '/test', {});
  assert.deepEqual(codeOf(r), [502, 'test_failed']);
  assert.doesNotMatch(r.raw, /secret/);
});

// ─── The life of the data ───────────────────────────────────────

async function withMail(tag) {
  const x = await board(tag);
  await x.mail('PATCH', '', { version: 0, on: true });
  await x.mail('POST', '/people', { email: 'ann@client.test', name: 'Ann Reader', consent: true });
  const day = new Date('2026-12-05T13:00:00Z');
  await DashboardMail.create({
    dashboardId: x.id, workspaceId: x.t.wsA._id, organizationId: x.t.org._id, period: '2026-11', every: 'month', sendAt: day, nextTryAt: day, sentAt: day,
    expiresAt: new Date('2028-01-01T00:00:00Z'), status: 'sent', recipients: [{ email: 'ann@client.test', name: 'Ann Reader', status: 'sent', sentAt: day }],
  });
  return x;
}
const left = async (filter) => [await DashboardSchedule.countDocuments(filter), await DashboardMail.countDocuments(filter)];

test('the list of what was sent', async () => {
  const x = await withMail('list');
  const { history } = (await x.mail('GET')).body.mail;
  assert.deepEqual(history, [{
    period: '2026-11', label: 'November 2026', every: 'month', status: 'sent', reason: null, sendAt: '2026-12-05T13:00:00.000Z', sentAt: '2026-12-05T13:00:00.000Z', triesUntil: null,
    people: [{ email: 'ann@client.test', name: 'Ann Reader', status: 'sent', note: null, sentAt: '2026-12-05T13:00:00.000Z' }],
  }]);
});

test('export: with the dashboard, addresses masked unless the owner exports the organization', async () => {
  const { serializeWorkspace } = require('../src/services/exportService');
  const x = await withMail('export');
  const file = async (opts) => JSON.parse(String((await serializeWorkspace(x.t.wsA._id, '', opts)).find((e) => e.name.startsWith('client-dashboards/')).data));
  const own = await file({ orgExport: true });
  assert.equal(own.email.schedule.every, 'month');
  assert.deepEqual([own.email.schedule.people[0].email, own.email.sent[0].people[0].email], ['ann@client.test', 'ann@client.test']);
  const masked = JSON.stringify(await file({}));
  assert.ok(!masked.includes('ann@client.test') && !masked.includes('Ann Reader'));
});

test('delete, erase, tear down and move', async () => {
  const deletionService = require('../src/services/deletionService');
  const teardown = require('../src/services/orgTeardown');
  const { REHOME_MODELS } = require('../src/services/workspaceRehome');

  const a = await withMail('erase');
  const counts = await deletionService.deleteWorkspaceData(a.t.wsA._id);
  assert.equal(counts.errors, undefined);
  assert.deepEqual(await left({ workspaceId: a.t.wsA._id }), [0, 0]);

  const b = await withMail('org');
  await deletionService.deleteOrgData(b.t.org._id);
  assert.deepEqual(await left({ organizationId: b.t.org._id }), [0, 0]);

  const c = await withMail('down');
  const { steps } = await teardown.teardownWorkspace(c.t.wsA._id);
  assert.deepEqual(steps.filter((s) => s.step.startsWith('dashboard email')).map((s) => s.ok), [true, true]);
  assert.deepEqual(await left({ workspaceId: c.t.wsA._id }), [0, 0]);

  for (const name of ['DashboardSchedule', 'DashboardMail']) assert.ok(REHOME_MODELS.includes(name), name);
});
