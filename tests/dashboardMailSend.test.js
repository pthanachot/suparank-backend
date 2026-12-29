/**
 * The hourly run of the dashboard e-mails with a real database, a stubbed
 * sender and a stubbed clock: what goes out, to whom, once, and why not.
 *   node --test tests/dashboardMailSend.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const rig = require('./helpers/dashboardRig');
const { call, W, tile } = rig;
const DashboardSchedule = require('../src/models/DashboardSchedule');
const DashboardMail = require('../src/models/DashboardMail');
const emailService = require('../src/utils/emailService');
const systemSettings = require('../src/services/systemSettingsService');
const reportEmailService = require('../src/services/reportEmailService');
const limits = require('../src/services/dashboards/limits');
const { tick, mayHaveArrived, PER_DAY, _deps } = require('../src/services/dashboards/mail/tick');
const { HOUR_MS, DAY_MS } = require('../src/services/dashboards/mail/timing');

const real = { send: emailService.sendEmail, settings: systemSettings.getSettings };
let out = []; // what would have left
let sender = null;

before(async () => {
  await rig.start();
  await Promise.all([DashboardSchedule.init(), DashboardMail.init()]);
}, { timeout: 120000 });
after(async () => {
  emailService.sendEmail = real.send;
  systemSettings.getSettings = real.settings;
  await rig.stop();
});
beforeEach(async () => {
  await rig.reset();
  out = [];
  sender = null;
  _deps.pause = async () => {};
  systemSettings.getSettings = real.settings;
  emailService.sendEmail = async (options) => {
    if (sender) await sender(options);
    out.push(options);
    return { messageId: `<${out.length}@test>` };
  };
});

const SEND = new Date('2027-01-05T13:00:00Z');
const later = (ms) => new Date(SEND.getTime() + ms);
const run = (now = later(20 * 60 * 1000)) => tick({ now });
const total = (value, previous) => ({ value, previous, change: value - previous, changePct: previous ? ((value - previous) / previous) * 100 : null });

const NUMBERS = { 'gsc.clicks': total(12480, 11140), 'gsc.position': total(8.4, 9.6), 'gsc.impressions': total(300000, 310000), 'ga4.sessions': total(0, 0) };
const answer = (change = {}) => (call_) => ({
  generatedAt: 'now',
  results: Object.fromEntries(call_.queries.map((q) => [q.id, {
    status: 'ok', range: { start: '2026-12-01', end: '2026-12-31' }, previousRange: { start: '2026-11-01', end: '2026-11-30' },
    currency: null, notes: [], totals: Object.fromEntries(q.metrics.map((m) => [m, NUMBERS[m] || total(1, 1)])), ...change,
  }])),
});

/** A published dashboard with a link and an e-mail that is on for `people`. */
async function ready(tag, { people = ['one@client.test'], options = {}, plan, schedule = {}, tiles } = {}) {
  const t = await rig.seedOrg(tag, plan);
  const sources = await rig.addSources(t, t.wsA);
  const token = t.owner.token;
  const body = { name: 'Monthly view', clientName: 'Harbor Dental', sources, doc: { v: 1, tabs: [{ id: 'a', name: 'Search', tiles: tiles || [tile('clicks'), tile('place', { x: 3, metrics: ['gsc.position'] })] }] } };
  const made = await call('POST', W(t.wsA), { token, body });
  assert.equal(made.status, 201, made.raw);
  const { id } = made.body.dashboard;
  const at = W(t.wsA, `/${id}`);
  assert.equal((await call('POST', `${at}/publish`, { token, body: {} })).status, 200);
  const shared = await call('POST', `${at}/share`, { token, body: options });
  assert.equal(shared.status, 201, shared.raw);
  const when = new Date('2026-12-20T00:00:00Z');
  await DashboardSchedule.create({
    dashboardId: id, workspaceId: t.wsA._id, organizationId: t.org._id, on: true, activeFrom: when,
    people: people.map((email) => ({ email, addedAt: when, consentAt: when })), ...schedule,
  });
  rig.answerWith(answer());
  return { t, id, at, token, url: shared.body.share.url };
}
const unsubscribe = (x, email) => reportEmailService.suppress({ workspaceId: x.t.wsA._id, organizationId: x.t.org._id, email });
const rowOf = (x) => DashboardMail.findOne({ dashboardId: x.id }).lean();
const stateOf = async (x) => { const r = await rowOf(x); return r && [r.status, r.reason, r.recipients.map((p) => p.status)]; };

// ─── What goes out ──────────────────────────────────────────────

test('one e-mail for each person, once, with the numbers of the page and its link', async () => {
  const x = await ready('go', { people: ['one@client.test', 'two@client.test'] });
  assert.equal((await run(later(-60000))).opened, 0, 'not before its time');
  const r = await run();
  assert.deepEqual([r.opened, r.sent, r.errors], [1, 2, 0]);
  assert.deepEqual(out.map((m) => m.to), ['one@client.test', 'two@client.test']);
  const [m] = out;
  assert.equal(m.subject, 'Harbor Dental: December 2026 in numbers');
  assert.equal(m.brandStrict, true);
  assert.equal(String(m.orgId), String(x.t.org._id));
  for (const part of [m.html, m.text]) {
    for (const said of ['12,480', '8.4', `${x.url}?range=2026-12`, 'Compared with November 2026']) assert.ok(part.includes(said), said);
  }
  assert.match(m.text, /up 12%/);
  assert.match(m.text, /because Org go added your address/, 'the agency, also without a brand of its own');
  assert.match(m.headers['List-Unsubscribe'], /^<https:\/\/app\.platform\.test\/.+>$/);
  assert.notEqual(m.headers['List-Unsubscribe'], out[1].headers['List-Unsubscribe'], 'a link of their own');
  assert.deepEqual(await stateOf(x), ['sent', null, ['sent', 'sent']]);
  // Asked as the client link asks: the client's numbers, the month, the month before.
  const [asked] = rig.asked;
  assert.deepEqual([asked.ctx.audience, asked.range.month, asked.compare], ['client', '2026-12', 'previous']);

  for (const h of [1, 2, 24, 80, 24 * 20]) await run(later(h * HOUR_MS));
  assert.equal(out.length, 2, 'never again for this month');
  await run(new Date('2027-02-05T13:20:00Z'));
  assert.equal(out.length, 4, 'and again for the next one');
  assert.match(out[3].subject, /January 2027/);
});

test('every week: the last 7 days against the 7 before, over New Year', async () => {
  const x = await ready('week', { schedule: { every: 'week', weekday: 5 } });
  rig.answerWith(answer({ range: { start: '2026-12-25', end: '2026-12-31' } }));
  await run(new Date('2027-01-01T13:20:00Z'));
  assert.equal(out.length, 1);
  assert.equal(out[0].subject, 'Harbor Dental: last 7 days in numbers');
  assert.ok(out[0].text.includes(`${x.url}?range=7d`));
  assert.match(out[0].text, /^Dec 25 to Dec 31, compared with the 7 days before\.$/m);
  assert.deepEqual(rig.asked[0].range, { preset: '7d' });
  await run(new Date('2027-01-07T13:20:00Z'));
  await run(new Date('2027-01-08T13:20:00Z'));
  assert.equal(out.length, 2);
  assert.deepEqual((await DashboardMail.find({ dashboardId: x.id }).sort({ sendAt: 1 }).lean()).map((r) => r.period), ['2026-W53', '2027-W01']);
});

test('the numbers: reading order, no doubles, no empty ones, at most six', async () => {
  const many = ['gsc.impressions', 'gsc.clicks', 'gsc.clicks', 'ga4.sessions', 'gsc.position', 'gsc.ctr', 'ai.mentions', 'ga4.users', 'ga4.keyEvents'];
  await ready('many', { tiles: many.map((key, i) => tile(`t${i}`, { x: (i % 4) * 3, y: Math.floor(i / 4) * 3, metrics: [key] })).reverse() });
  await run();
  const lines = out[0].text.split('\n');
  const from = lines.findIndex((l) => l.startsWith('Compared with')) + 2;
  const numbers = lines.slice(from, lines.indexOf('', from));
  assert.equal(numbers.length, 6, numbers.join('\n'));
  assert.match(numbers[0], /300,000/);
  assert.match(numbers[1], /12,480/);
  assert.match(numbers[2], /8\.4/, 'the second clicks and the zero are left out');
  assert.match(numbers[2], /up 1\.2/, 'a better place is up');
});

test('a chart with one number has the name of the page. With more, each number has its own', async () => {
  await ready('names', { tiles: [
    { ...tile('one', { w: 6 }), type: 'trend', title: 'Visits from search' },
    { ...tile('two', { x: 6, w: 6, metrics: ['gsc.impressions', 'gsc.position'] }), type: 'trend', title: 'How we are seen' },
  ] });
  await run();
  assert.match(out[0].text, /Visits from search: 12,480/);
  assert.match(out[0].text, /300,000/);
  assert.doesNotMatch(out[0].text, /How we are seen/);
});

test('every week: sources that end on other days are said so', async () => {
  await ready('ends', { schedule: { every: 'week', weekday: 2 } });
  const good = answer({ range: { start: '2026-12-29', end: '2027-01-04' } });
  rig.answerWith((c) => {
    const all = good(c);
    for (const q of c.queries) if (q.metrics.includes('gsc.position')) all.results[q.id].range = { start: '2026-12-26', end: '2027-01-01' };
    return all;
  });
  await run();
  assert.match(out[0].text, /^7 days between Dec 26 and Jan 4, compared with the 7 days before\.$/m);
});

test('days that are still being counted: the change has no color, in the number and in its sentence', async () => {
  NUMBERS['ga4.aiSessions'] = total(153, 158);
  await ready('settle', { schedule: { every: 'week', weekday: 2 }, tiles: [tile('ai', { metrics: ['ga4.aiSessions'] })] });
  rig.answerWith(answer({ notes: ['ga4_settling'], range: { start: '2026-12-28', end: '2027-01-03' }, previousRange: { start: '2026-12-21', end: '2026-12-27' } }));
  await run();
  assert.match(out[0].text, /153 \(down 3\.2%\. The last days are still being counted\)/);
  assert.match(out[0].text, /- AI assistants sent 153 visits, 3\.2% less than before\./);
  assert.doesNotMatch(out[0].html, /class="(tone-)?bad"/);
});

test('a link with a password says so. What is locked is not in the address', async () => {
  const x = await ready('pass', { options: { password: 'open sesame' } });
  await rig.ClientDashboard.updateOne({ _id: x.id }, { $set: { 'published.viewer': { dates: false, compare: false } } });
  await run();
  assert.match(out[0].text, /This page has a password\. Your agency has it\./);
  assert.doesNotMatch(out[0].html, /open sesame/);
  assert.ok(out[0].text.includes(`Open the dashboard: ${x.url}\n`), 'no dates in the address when the client may not change them');
  assert.match(out[0].text, /^The page shows the last 28 days\.$/m, 'and the e-mail says so');
});

test('white label: the brand of the agency everywhere, ours nowhere', async () => {
  const x = await ready('brand', { plan: 'agency-monthly' });
  await rig.BrandConfig.create({ scopeKey: rig.BrandConfig.scopeKeyFor(x.t.org._id), organizationId: x.t.org._id, productName: 'Harbor Studio', supportEmail: 'hello@harbor.test', primaryColor: '#0F766E', logoIconUrl: 'https://cdn.harbor.test/icon.png' });
  rig.forgetPlans();
  await run();
  assert.equal(out.length, 1);
  const [m] = out;
  assert.equal(m.fromName, 'Harbor Studio');
  assert.equal(m.replyTo, 'hello@harbor.test');
  assert.ok(m.html.includes('https://cdn.harbor.test/icon.png'));
  assert.ok(m.html.includes('#0F766E'));
  assert.match(m.text, /because Harbor Studio added your address/);
  assert.doesNotMatch(`${m.subject} ${m.fromName} ${m.html} ${m.text}`, /suparank/i);
});

// ─── Why not ────────────────────────────────────────────────────

test('it waits and says why, goes out when it is repaired, and ends after three days', async () => {
  const unlink = (x) => call('DELETE', `${x.at}/share`, { token: x.token });
  const cases = {
    link_off: unlink,
    link_ended: (x) => rig.DashboardShare.updateOne({ dashboardId: x.id }, { $set: { validUntil: new Date(Date.now() - 1000) } }),
    not_published: (x) => rig.ClientDashboard.updateOne({ _id: x.id }, { $set: { published: null } }),
    deleted: (x) => rig.ClientDashboard.updateOne({ _id: x.id }, { $set: { deletedAt: new Date() } }),
    not_paid: (x) => rig.setPlan(x.t.org, null),
    suspended: (x) => rig.Organization.updateOne({ _id: x.t.org._id }, { $set: { lifecycleStatus: 'suspended' } }),
    locked: (x) => rig.Workspace.updateOne({ _id: x.t.wsA._id }, { $set: { locked: true } }),
    mail_off: () => { systemSettings.getSettings = () => ({ emailNotificationsEnabled: false }); },
  };
  for (const [code, breakIt] of Object.entries(cases)) {
    systemSettings.getSettings = real.settings;
    const x = await ready(code.replace('_', '-'));
    await breakIt(x);
    await run();
    assert.deepEqual(await stateOf(x), ['waiting', code, []], code);
    await run(later(3 * DAY_MS + HOUR_MS));
    assert.deepEqual(await stateOf(x), ['skipped', code, []], code);
    await DashboardMail.deleteMany({});
    await DashboardSchedule.deleteMany({});
  }
  assert.equal(out.length, 0);
  systemSettings.getSettings = real.settings;

  const y = await ready('repair');
  await unlink(y);
  await run();
  await call('POST', `${y.at}/share/restore`, { token: y.token, body: {} });
  await run(later(5 * HOUR_MS));
  assert.deepEqual(await stateOf(y), ['sent', null, ['sent']]);
});

test('the switch of the whole feature stops it', async () => {
  const x = await ready('flag');
  await rig.FeatureFlag.updateOne({ key: 'clientDashboards' }, { enabled: false });
  rig.flagService.clearFlagCache();
  await run();
  assert.deepEqual(await stateOf(x), ['waiting', 'mail_off', []]);
  assert.equal(out.length, 0);
});

test('missed for more than three days: a line in the list, no e-mail', async () => {
  const x = await ready('missed');
  await run(later(4 * DAY_MS));
  assert.deepEqual(await stateOf(x), ['skipped', 'too_late', []]);
  assert.equal(out.length, 0);
});

test('turned off, or nobody on the list', async () => {
  const off = await ready('off');
  await DashboardSchedule.updateOne({ dashboardId: off.id }, { $set: { on: false } });
  const empty = await ready('empty', { people: [] });
  await run();
  assert.equal(await rowOf(off), null);
  assert.deepEqual(await stateOf(empty), ['skipped', 'no_people', []]);
  assert.equal(out.length, 0);
});

test('unsubscribed people get nothing. Reports and dashboards share the list', async () => {
  const x = await ready('stop', { people: ['one@client.test', 'two@client.test'] });
  await unsubscribe(x, 'two@client.test');
  await run();
  assert.deepEqual(out.map((m) => m.to), ['one@client.test']);
  assert.deepEqual(await stateOf(x), ['sent', null, ['sent', 'skipped']]);

  const y = await ready('stop2');
  await unsubscribe(y, 'one@client.test');
  await run();
  assert.deepEqual(await stateOf(y), ['skipped', 'all_unsubscribed', ['skipped']]);
  assert.equal(out.length, 1);
});

test('somebody who leaves while the others get theirs', async () => {
  const x = await ready('leave', { people: ['one@client.test', 'two@client.test', 'three@client.test'] });
  sender = async ({ to }) => {
    if (to !== 'one@client.test') return;
    await unsubscribe(x, 'two@client.test');
    await DashboardSchedule.updateOne({ dashboardId: x.id }, { $pull: { people: { email: 'three@client.test' } } });
  };
  await run();
  assert.deepEqual(out.map((m) => m.to), ['one@client.test']);
  assert.deepEqual((await rowOf(x)).recipients.map((r) => r.note), [null, 'unsubscribed', 'removed']);
});

test('the link is turned off while the others get theirs: nobody after that. A new address: made again', async () => {
  const x = await ready('middle', { people: ['one@client.test', 'two@client.test'] });
  sender = async ({ to }) => { if (to === 'one@client.test') await call('DELETE', `${x.at}/share`, { token: x.token }); };
  await run();
  assert.deepEqual(out.map((m) => m.to), ['one@client.test']);
  assert.deepEqual(await stateOf(x), ['waiting', 'link_off', ['sent', 'pending']]);
  const again = await call('POST', `${x.at}/share`, { token: x.token, body: {} });
  assert.equal(again.status, 200, again.raw);
  await run(later(80 * 60 * 1000));
  assert.deepEqual(await stateOf(x), ['sent', null, ['sent', 'sent']]);

  const z = await ready('address', { people: ['one@client.test', 'two@client.test'] });
  let fresh = null;
  sender = async ({ to }) => { if (to === 'one@client.test') fresh = (await call('POST', `${z.at}/share/rotate`, { token: z.token, body: {} })).body.share.url; };
  await run();
  assert.deepEqual(await stateOf(z), ['waiting', null, ['sent', 'pending']]);
  await run(later(80 * 60 * 1000));
  assert.deepEqual(await stateOf(z), ['sent', null, ['sent', 'sent']]);
  assert.notEqual(fresh, z.url);
  assert.ok(out[3].text.includes(fresh));

  const y = await ready('version', { people: ['one@client.test', 'two@client.test'] });
  sender = async ({ to }) => { if (to === 'one@client.test') await rig.ClientDashboard.updateOne({ _id: y.id }, { $set: { publishedAt: new Date() } }); };
  await run();
  assert.deepEqual(await stateOf(y), ['waiting', null, ['sent', 'pending']]);
  await run(later(80 * 60 * 1000));
  assert.deepEqual(await stateOf(y), ['sent', null, ['sent', 'sent']]);
  assert.equal(out.length, 6);
});

test('turned off and on again, or another rhythm: one that waited does not go out later', async () => {
  const waiting = async (tag) => {
    const x = await ready(tag);
    await rig.DashboardShare.updateOne({ dashboardId: x.id }, { $set: { validUntil: new Date(Date.now() - 1000) } });
    await run();
    assert.deepEqual(await stateOf(x), ['waiting', 'link_ended', []]);
    await rig.DashboardShare.updateOne({ dashboardId: x.id }, { $set: { validUntil: null } });
    let version = 0;
    const save = async (body) => {
      const r = await call('PATCH', `${x.at}/mail`, { token: x.token, body: { version, ...body } });
      assert.equal(r.status, 200, r.raw);
      version += 1;
      // The route has the real clock. Here it is some minutes after the run.
      await DashboardSchedule.updateOne({ dashboardId: x.id }, { $set: { activeFrom: later(HOUR_MS) } });
    };
    return { x, save };
  };
  const a = await waiting('offon');
  await a.save({ on: false });
  await a.save({ on: true });
  const b = await waiting('rhythm');
  await b.save({ every: 'week' });
  const c = await waiting('hour');
  await c.save({ hourUtc: 14 });
  await run(later(80 * 60 * 1000));
  assert.deepEqual(await stateOf(a.x), ['skipped', 'off', []]);
  assert.deepEqual(await stateOf(b.x), ['skipped', 'changed', []]);
  assert.deepEqual(await stateOf(c.x), ['sent', null, ['sent']], 'another hour changes nothing for this one');
  assert.equal(out.length, 1);
});

test('an organization has a limit for one day. The rest goes out the next day', async () => {
  const x = await ready('limit', { people: ['one@client.test', 'two@client.test'] });
  await limits.add(['mail', x.t.org._id], DAY_MS, { by: PER_DAY - 1, now: SEND.getTime() });
  await run();
  assert.deepEqual(out.map((m) => m.to), ['one@client.test']);
  assert.deepEqual(await stateOf(x), ['waiting', 'day_limit', ['sent', 'pending']]);
  await run(later(DAY_MS));
  assert.deepEqual(await stateOf(x), ['sent', null, ['sent', 'sent']]);
});

test('no number has an answer: not sent. Numbers on their way: later', async () => {
  const x = await ready('none');
  rig.answerWith(answer({ status: 'not_connected', totals: undefined }));
  await run();
  assert.deepEqual(await stateOf(x), ['skipped', 'no_data', ['pending']]);

  const y = await ready('slow');
  rig.answerWith(answer({ status: 'busy', totals: undefined }));
  await run();
  assert.deepEqual((await stateOf(y)).slice(0, 2), ['waiting', 'no_data']);
  rig.answerWith(answer());
  await run(later(80 * 60 * 1000));
  assert.equal((await stateOf(y))[0], 'sent');
  assert.equal(out.length, 1);

  // One source stays away: after some runs it goes out with the others.
  const z = await ready('half');
  const good = answer();
  rig.answerWith((c) => {
    const all = good(c);
    for (const q of c.queries) if (q.metrics.includes('gsc.position')) all.results[q.id] = { status: 'unavailable', notes: [] };
    return all;
  });
  for (let h = 0; h < 6; h += 1) await run(later(h * HOUR_MS + 20 * 60 * 1000));
  assert.equal((await stateOf(z))[0], 'sent');
  assert.match(out[1].text, /12,480/);
  assert.equal(out.length, 2);
});

// ─── Once, whatever happens ─────────────────────────────────────

test('two servers at once', async () => {
  const all = [];
  for (let i = 0; i < 6; i += 1) all.push(await ready(`two${i}`, { people: ['one@client.test', 'two@client.test', 'three@client.test'] }));
  sender = () => new Promise((r) => { setTimeout(r, 5); });
  await Promise.all([run(), run(), run()]);
  assert.equal(out.length, 18);
  assert.equal(await DashboardMail.countDocuments({ status: 'sent' }), 6);
});

test('a server that stops between claim and answer: not known, and never again', async () => {
  const x = await ready('crash', { people: ['one@client.test', 'two@client.test'] });
  const now = later(20 * 60 * 1000);
  // What the database holds when the process dies while the mail server has the first e-mail.
  await DashboardMail.create({
    dashboardId: x.id, workspaceId: x.t.wsA._id, organizationId: x.t.org._id, period: '2026-12', every: 'month', sendAt: SEND, nextTryAt: SEND,
    expiresAt: later(400 * DAY_MS), status: 'sending', leaseOwner: 'dead', leaseUntil: new Date(now.getTime() + 15 * 60 * 1000),
    recipients: [{ email: 'one@client.test', status: 'sending', attempts: 1, claimedAt: now }, { email: 'two@client.test', status: 'pending' }],
  });
  await run(new Date(now.getTime() + 60000));
  assert.equal(out.length, 0, 'the other process may still be alive');
  await run(later(80 * 60 * 1000));
  assert.deepEqual(out.map((m) => m.to), ['two@client.test']);
  assert.deepEqual(await stateOf(x), ['partly', 'failed', ['uncertain', 'sent']]);
  await run(later(5 * HOUR_MS));
  assert.equal(out.length, 1);
});

test('the mail server refuses: three tries. It goes silent: none', async () => {
  const x = await ready('refuse');
  sender = async () => { throw Object.assign(new Error('550 no such user'), { responseCode: 550 }); };
  for (let h = 0; h < 6; h += 1) await run(later(h * HOUR_MS + 20 * 60 * 1000));
  assert.deepEqual(await stateOf(x), ['failed', 'failed', ['failed']]);
  assert.equal((await rowOf(x)).recipients[0].attempts, 3);

  const y = await ready('silent');
  let calls = 0;
  sender = async () => { calls += 1; throw Object.assign(new Error('Timeout'), { code: 'ETIMEDOUT' }); };
  for (let h = 0; h < 4; h += 1) await run(later(h * HOUR_MS + 20 * 60 * 1000));
  assert.equal(calls, 1);
  assert.deepEqual(await stateOf(y), ['failed', 'failed', ['uncertain']]);

  const z = await ready('back');
  let first = true;
  sender = async () => { if (first) { first = false; throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ESOCKET', syscall: 'connect' }); } };
  await run();
  assert.deepEqual((await stateOf(z)).slice(0, 2), ['waiting', 'failed']);
  await run(later(80 * 60 * 1000));
  assert.deepEqual(await stateOf(z), ['sent', null, ['sent']]);
});

test('which errors may hide an e-mail that arrived', () => {
  const e = (message, extra) => Object.assign(new Error(message), extra);
  assert.equal(mayHaveArrived(e('Timeout', { code: 'ETIMEDOUT' })), true);
  assert.equal(mayHaveArrived(e('read ECONNRESET', { code: 'ECONNRESET', syscall: 'read' })), true);
  for (const sure of [
    e('Connection timeout', { code: 'ETIMEDOUT' }), e('Greeting never received', { code: 'ETIMEDOUT' }), e('connect ECONNREFUSED 127.0.0.1:587', { code: 'ESOCKET', syscall: 'connect' }),
    e('Invalid login', { code: 'EAUTH', responseCode: 535 }), e('getaddrinfo ENOTFOUND', { code: 'EDNS' }), e('brand', { code: 'BRAND_LOOKUP_FAILED' }), e('anything'),
  ]) assert.equal(mayHaveArrived(sure), false, sure.message);
});

test('a broken dashboard never stops the others', async () => {
  const x = await ready('broken');
  const y = await ready('fine');
  const good = answer();
  rig.answerWith((c) => { if (String(c.ctx.workspaceId) === String(x.t.wsA._id)) throw new Error('boom'); return good(c); });
  const r = await run();
  assert.equal((await stateOf(y))[0], 'sent');
  assert.equal((await stateOf(x))[0], 'waiting');
  assert.ok(r.sent === 1);
});

test('a schedule that cannot be opened never stops the others', async () => {
  const x = await ready('odd');
  const y = await ready('even');
  const create = DashboardMail.create.bind(DashboardMail);
  DashboardMail.create = async (row) => { if (String(row.dashboardId) === x.id) throw new Error('boom'); return create(row); };
  try {
    const r = await run();
    assert.deepEqual([r.opened, r.sent, r.errors], [1, 1, 1]);
  } finally {
    DashboardMail.create = create;
  }
  assert.equal((await stateOf(y))[0], 'sent');
  await run(later(HOUR_MS));
  assert.equal((await stateOf(x))[0], 'sent', 'and it gets its own in the next run');
});

test('the database removed the dashboard: the schedule and the addresses go too', async () => {
  const x = await ready('gone');
  await run();
  await rig.ClientDashboard.deleteOne({ _id: x.id });
  await run(later(2 * HOUR_MS));
  assert.deepEqual([await DashboardSchedule.countDocuments({}), await DashboardMail.countDocuments({})], [0, 0]);
});
