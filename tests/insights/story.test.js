/**
 * Ten weeks in the life of 67 visitors and 46 accounts, played through the real
 * code: /api/track, the counting middleware, the jobs, and the admin answers.
 *
 * The clock of this process starts on 20 December 2026 and ends on Wednesday,
 * 10 March 2027, 12:00 UTC. Every expected number below was counted by hand
 * from the lines of play(), before the code was asked. When a number differs,
 * count again by hand first: do not copy the answer of the code.
 *
 * The last 28 days are 11 February to 10 March, the 28 days before them are
 * 14 January to 10 February.
 */
const h = require('./helpers');
const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { model, service, person, put, token, vid, DAY } = h;

const trackRoutes = require('../../src/routes/trackRoutes');
const adminRoutes = require('../../src/routes/adminInsightsRoutes');
const featureUsage = require('../../src/middleware/featureUsage');
const jobs = service('jobs');
const buffer = service('usageBuffer');

/** '02-19 09:30' is in 2027, '12-20 09:00' in 2026. */
const T = (text) => new Date(`${text.startsWith('12-') ? 2026 : 2027}-${text.replace(' ', 'T')}${text.length > 11 ? '' : ':00.000'}Z`);
const NOW = T('03-10 12:00');
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const numbers = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

let server;
let base;
let boss;
const who = {}; // name -> person

// ─── The stage ───────────────────────────────────────────────────

const plan = []; // [time, what happens]
const at = (text, act) => plan.push([+T(text), plan.length, act]);

let address = 0;
/** One batch of a browser. `n` is the visitor, `as` the name of the person who is signed in. */
async function track(n, events, { w = 'd', o, as, claims, ua = CHROME } = {}) {
  address += 1;
  const held = buffer._size();
  const res = await fetch(`${base}/api/track`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'User-Agent': ua, 'X-Forwarded-For': `10.0.${address >> 8}.${address & 255}`,
      ...(as ? { Authorization: `Bearer ${token(who[as], claims)}` } : {}),
    },
    body: JSON.stringify({ v: 1, vid: vid(n), sid: 'visit-000001', w, ...(o ? { o } : {}), e: events }),
  });
  assert.equal(res.status, 204);
  // The answer comes first, the rest after it. Batches that must not count never arrive.
  for (let i = 0; i < 20 && buffer._size() === held; i++) await new Promise((r) => { setTimeout(r, 2); });
}
const pv = (p, i) => ({ k: 'pv', g: 0, p, i });
const click = (p, i, n, more) => ({ k: 'ck', g: 0, p, i, n, ...more });
const named = (p, i, n) => ({ k: 'ev', g: 0, p, i, n });

/** One request to our API that takes `ms`, seen by the counting middleware. */
async function request(path, { as, status = 200, ms = 200, code, method = 'POST', org, more = {} } = {}) {
  const real = Date.now();
  await new Promise((resolve, reject) => {
    stub = (req, res) => {
      if (as) req.user = { userId: who[as]._id, ...more.user };
      if (more.role) req.workspaceRole = more.role;
      if (as) req.workspace = { organizationId: (org || who[as].org)._id };
      res.once('close', resolve);
      mock.timers.setTime(real + ms);
      res.status(status).json(code ? { code } : { ok: true });
    };
    fetch(base + path, { method }).then((r) => r.text()).catch(reject);
  });
  mock.timers.setTime(real);
}
let stub;
const search = (as, more) => request('/api/workspace/1042/keywords/search', { as, ...more });

const change = (name, filter, set) => model(name).collection.updateOne(filter, { $set: { ...set, updatedAt: new Date() } });
const site = (p) => put('Site', { organizationId: p.org._id, createdAt: new Date() });
const keyword = (p) => put('KeywordResearchHistory', { workspaceId: p.ws._id, seedKeyword: 'seo', createdAt: new Date(), searchedAt: new Date() });
const credit = (p, by = p) => put('CreditTransaction', { organizationId: p.org._id, userId: by._id, type: 'deduction', createdAt: new Date() });
let article = 0;
const content = (p, more) => put('Content', { workspaceId: p.ws._id, contentNumber: article += 1, createdAt: new Date(), ...more });
const checkout = (org, live = true) => put('AuditLog', { action: 'billing.checkout_started', organizationId: org._id, meta: { live }, impersonatedBy: null, createdAt: new Date() });
const pays = (org, more = {}) => h.sub(org._id, { payments: [[new Date(), 2900]], createdAt: new Date(), currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 28 * DAY), ...more });
const subOf = (name, set) => change('Subscription', { organizationId: who[name].org._id }, set);

// Visitors: a = 100.., b = 200.., c = 300.., p = 400..
const [a, b, c, p] = [100, 200, 300, 400].map((from) => (i) => from + i);
let view = 0; // every page view has its own number
const [START, YEARLY, COMPARE] = ['Start free trial|main|link', 'Yearly|main|switch', 'Compare all features|main|button'];
const NEWS = '@newsletter-footer';

/** Everything that happens, in the order of writing. It is played in the order of time. */
function play() {
  // Customers from before the release, our own staff, and what they do.
  at('12-20 09:00', async () => { who.E1 = await person({ at: new Date() }); who.E2 = await person({ at: new Date() }); });
  at('01-02 09:00', async () => { boss = who.boss = await person({ at: new Date(), email: 'boss@example.com' }); });
  at('01-05 10:00', () => track(c(9), [pv('/pricing', view += 1)], { as: 'E2' })); // notice time: nothing is kept
  at('01-20 10:00', () => track(c(9), [pv('/workspace/[n]', view += 1)], { as: 'E2' })); // the notice is over
  for (const day of ['01-10', '01-20', '02-14']) at(`${day} 12:00`, () => search('E1'));
  at('02-20 08:00', () => track(c(1), [pv('/login', view += 1)], { o: { lp: '/login' } }));
  at('02-20 08:02', () => track(c(1), [pv('/workspace/[n]', view += 1)], { as: 'E1' }));

  // 30 visitors of January. 22 sign up (D1 to D22), 8 look and leave.
  for (const i of numbers(1, 22)) {
    const n = view += 1;
    at('01-18 09:00', () => track(p(i), [pv('/', view += 1)], { o: { rh: 'www.google.com', lp: '/' } }));
    at('01-18 09:30', () => track(p(i), [pv('/pricing', n)]));
    at('01-18 09:31', () => track(p(i), [click('/pricing', n, START)]));
    at('01-18 10:00', () => track(p(i), [named('/register', view += 1, 'signup_start')]));
    at('01-18 10:30', async () => { who[`D${i}`] = await person({ at: new Date() }); });
    at('01-18 10:31', () => track(p(i), [pv('/workspace/[n]', view += 1)], { as: `D${i}` }));
    if (i <= 18) at('01-18 11:30', () => site(who[`D${i}`]));
    at('01-18 12:00', () => search(`D${i}`));
    if (i <= 14) at('01-18 13:30', () => put('AiSearchClusterRun', { workspaceId: who[`D${i}`].ws._id, status: 'done', finishedAt: new Date() }));
    if (i <= 8) {
      at('01-20 09:00', () => credit(who[`D${i}`]));
      at('01-22 09:30', () => content(who[`D${i}`]));
      at('01-24 09:30', () => checkout(who[`D${i}`].org));
      at('01-24 09:36', () => pays(who[`D${i}`].org));
    }
    if (i <= 3) at('01-19 10:30', () => put('ObservationEvent', { event: 'upgrade_clicked', payload: { surface: 'editor-limit' }, organizationId: who[`D${i}`].org._id, impersonatedBy: null, createdAt: new Date() }));
  }
  for (const i of numbers(23, 30)) at('01-19 09:00', () => track(p(i), [pv('/', view += 1)], { w: 'm', o: { rh: 't.co', lp: '/' } }));
  at('02-10 09:00', () => subOf('D6', { status: 'canceled', canceledAt: new Date() })); // after 17 days
  for (const i of numbers(1, 5)) at('02-24 09:36', () => subOf(`D${i}`, { currentPeriodStart: new Date(), currentPeriodEnd: T('03-24 09:36') }));
  at('03-01 09:00', () => subOf('D7', { status: 'canceled', canceledAt: new Date() })); // after 36 days
  at('03-01 09:00', () => subOf('D8', { status: 'past_due', pastDueSince: new Date() }));

  // Accounts at the two sides of midnight.
  at('02-10 23:59:59.999', async () => { who.C0 = await person({ at: new Date() }); });
  at('02-17 23:59:59.000', () => put('BrandConfig', { organizationId: who.C0.org._id, scopeKey: String(who.C0.org._id), createdAt: new Date() }));
  at('02-11 00:00:00.000', async () => { who.C1 = await person({ at: new Date(), onboarding: { businessType: 'marketing_agency' } }); });
  at('02-19 00:00', async () => { who.C1.map = await put('Sitemap', { organizationId: who.C1.org._id, workspaceId: who.C1.ws._id, domain: 'example.com', createdAt: new Date() }); });
  at('02-19 00:30', () => change('Sitemap', { _id: who.C1.map._id }, { crawlStatus: 'completed', crawlCompletedAt: new Date() }));

  // 24 visitors who do not sign up.
  for (const i of numbers(1, 24)) {
    const n = view += 1; // the page view of /pricing on their first day
    if (i <= 10) at('02-15 10:00', () => track(a(i), [pv('/', view += 1)], { o: { rh: 'www.google.com', lp: '/' } }));
    else if (i <= 16) {
      at('02-16 10:00', () => track(a(i), [pv('/blog/seo-retainer', view += 1)], { o: { us: 'google', um: 'cpc', uc: 'spring', rh: 'www.google.com', lp: '/blog/seo-retainer', ad: 1 } }));
      at('02-16 10:12', () => track(a(i), [pv('/pricing', n)]));
      at('02-16 10:13', () => track(a(i), [click('/pricing', n, START, i <= 14 ? { q: 1 } : i === 15 ? { q: 2 } : {}), click('/pricing', n, COMPARE)]));
    } else if (i <= 20) {
      at('02-17 10:00', () => track(a(i), [pv('/', view += 1)], { o: { rh: 'www.google.com', lp: '/' } }));
      at('02-17 10:06', () => track(a(i), [pv('/pricing', n)]));
      at('02-17 10:07', () => track(a(i), [click('/pricing', n, COMPARE)]));
      at('02-17 10:30', () => track(a(i), [pv('/register', view += 1)]));
      at('02-17 10:36', () => track(a(i), [named('/register', view, 'signup_start')]));
      at('02-17 10:37', () => track(a(i), [named('/register', view, 'signup_start')])); // twice: counts once
    } else at('03-08 10:00', () => track(a(i), [pv('/', view += 1)], { w: 't', o: { lp: '/' } }));
    if (i === 11) {
      at('02-16 10:14', () => track(a(i), [{ k: 'pe', g: 0, p: '/pricing', i: n, at: 10, sc: 40 }]));
      at('02-16 10:16', () => track(a(i), [{ k: 'pe', g: 0, p: '/pricing', i: n, at: 20, sc: 80 }])); // came back to the same view
    }
    if (i === 12) at('02-16 10:14', () => track(a(i), [{ k: 'pe', g: 0, p: '/pricing', i: n, at: 50, sc: 100 }]));
    if (i >= 11 && i <= 13) at('02-16 10:15', () => track(a(i), [{ k: 'fs', g: 0, p: '/pricing', i: n, n: `${NEWS}|footer|form` }]));
    if (i === 11 || i === 12) at('02-16 10:16', () => track(a(i), [{ k: 'fo', g: 0, p: '/pricing', i: n, n: `${NEWS}|footer|form` }]));
    if (i === 13) at('02-16 10:16', () => track(a(i), [1, 2].flatMap(() => [{ k: 'fx', g: 0, p: '/pricing', i: n, n: `${NEWS}|footer|form` }, { k: 'fd', g: 0, p: '/pricing', i: n, n: `${NEWS}|Email address` }])));
    if (i >= 11 && i <= 20) { // all ten look at the prices again on the 18th
      const again = view += 1;
      at(i === 17 ? '02-18 23:59:50.000' : '02-18 15:00', () => track(a(i), [pv('/pricing', again)]));
      at(i === 17 ? '02-18 23:59:55.000' : '02-18 15:01', () => track(a(i), [click('/pricing', again, YEARLY, { q: i === 13 ? 2 : 1 }), ...(i === 12 ? [click('/pricing', again, YEARLY, { q: 1 })] : [])]));
      if (i === 11) at('02-18 15:02', () => track(a(i), [click('/pricing', again, START), click('/pricing', again, START), { k: 'rg', g: 0, p: '/pricing', i: again, n: START }]));
      if (i === 17) at('02-19 00:00:20.000', () => track(a(i), [click('/pricing', again, START)])); // opened before midnight, pressed after it
    }
  }

  // 12 people from an AI assistant who all sign up (B1 to B12).
  for (const i of numbers(1, 12)) {
    const B = `B${i}`;
    const [n, late] = [view += 1, view += 1];
    const phone = (time, events, more) => at(time, () => track(b(i), events, { w: 'm', ...more }));
    phone('02-19 09:00', [pv('/tools/sitemap-checker', view += 1)], { o: { rh: 'chatgpt.com', lp: '/tools/sitemap-checker' } });
    phone('02-19 09:06', [named('/tools/sitemap-checker', view, 'tool_run')]);
    phone('02-19 09:08', [pv('/pricing', n)]);
    phone('02-19 09:09', [click('/pricing', n, YEARLY, { q: i === 2 ? 2 : 1 }), ...(i >= 5 ? [click('/pricing', n, COMPARE)] : [])]);
    if (i === 1) phone('02-19 09:10', [{ k: 'pe', g: 0, p: '/pricing', i: n, at: 40, sc: 60 }]);
    phone('02-19 09:10', [named('/pricing', n, 'signup_click')]);
    phone('02-19 09:11', [pv('/register', view += 1)]);
    phone('02-19 09:12', [named('/register', view, 'signup_start')]);
    phone('02-19 09:29', [click('/register', view, 'Create account|main|submit')]);
    at('02-19 09:30', async () => { who[B] = await person({ at: new Date() }); });
    phone('02-19 09:31', [pv('/workspace/[n]', view += 1)], { as: B });
    if (i <= 6 || i === 10) { // one after the other
      at('02-20 09:30', () => site(who[B]));
      at('02-21 09:30', () => keyword(who[B]));
      at('02-22 09:30', () => credit(who[B]));
      at('02-23 10:00', () => content(who[B]));
      at('02-25 10:00', () => checkout(who[B].org, i !== 10));
      at('02-25 10:06', () => pays(who[B].org, { livemode: i !== 10 })); // B10 pays with a test card
    }
    if (i <= 6) {
      phone('02-21 09:29', [pv('/workspace/[n]/keyword-research', view += 1)], { as: B });
      at('02-22 12:00', () => request('/api/workspace/1042/content', { as: B }));
    }
    if (i <= 4) {
      phone('02-25 09:30', [pv('/settings/billing', view += 1)], { as: B });
      phone('03-01 10:00', [pv('/pricing', late)], { as: B });
      phone('03-01 10:01', [click('/pricing', late, COMPARE), ...(i === 1 ? [click('/pricing', late, '@pricing-agency|main|button')] : [])], { as: B });
    }
    if (i >= 7 && i <= 9) { // two days, and a third one too late
      at('02-19 10:30', () => put('Avatar', { workspace: who[B].ws._id, name: 'Reader', createdAt: new Date() }));
      at('02-19 12:00', async () => { who[B].text = await content(who[B]); });
      at('02-19 12:30', () => change('Content', { _id: who[B].text._id }, { score: 60, analyzedAt: new Date() }));
      at('02-24 09:00', () => credit(who[B]));
      at('03-06 09:00', () => credit(who[B]));
    }
  }
  at('02-21 10:30', () => put('ObservationEvent', { event: 'quota_denied', payload: {}, organizationId: who.B1.org._id, impersonatedBy: null, createdAt: new Date() }));
  at('02-28 10:00', () => model('Subscription').collection.updateOne({ organizationId: who.B5.org._id }, { $set: { status: 'canceled', canceledAt: new Date(), 'paymentHistory.0.status': 'refunded', updatedAt: new Date() } }));
  at('03-01 08:00', () => subOf('B6', { cancelAtPeriodEnd: true, canceledAt: new Date() })); // paid until 25 March
  at('02-20 14:00', () => request('/api/workspace/1042/content', { as: 'B11', status: 402, code: 'INSUFFICIENT_CREDITS' }));
  const b11 = view += 1;
  at('02-20 15:00', () => track(b(11), [pv('/pricing', b11)], { w: 'm', as: 'B11' }));
  at('02-20 15:01', () => track(b(11), [1, 2, 3].map(() => click('/pricing', b11, '(own text)|main|button')), { w: 'm', as: 'B11' }));
  at('02-19 15:30', () => put('VisibilityAudit', { organizationId: who.B12.org._id, status: 'done', source: 'agency', finishedAt: new Date() }));

  // B1 has a second device that was here before the account.
  at('02-18 08:00', () => track(c(2), [pv('/', view += 1)], { o: { lp: '/' } }));
  at('02-22 08:00', () => track(c(2), [pv('/', view += 1)]));
  at('02-22 08:05', () => track(c(2), [pv('/workspace/[n]', view += 1)], { as: 'B1' }));

  // Two people on one computer: F1 comes from the newsletter, F2 signs up there after F1.
  const [first, second] = [view += 1, view += 1];
  at('02-21 09:00', () => track(c(3), [pv('/', view += 1)], { o: { us: 'newsletter', um: 'email', uc: 'december', lp: '/' } }));
  at('02-21 09:06', () => track(c(3), [pv('/pricing', first)]));
  at('02-21 09:07', () => track(c(3), [click('/pricing', first, START)]));
  at('02-21 09:11', () => track(c(3), [pv('/register', view += 1)]));
  at('02-21 09:12', () => track(c(3), [named('/register', view, 'signup_start')]));
  at('02-21 09:20', async () => { who.F1 = await person({ at: new Date() }); });
  at('02-21 09:21', () => track(c(3), [pv('/workspace/[n]', view += 1)], { as: 'F1' }));
  at('02-21 10:20', () => put('BrandConfig', { organizationId: who.F1.org._id, scopeKey: String(who.F1.org._id), createdAt: new Date() }));
  at('02-21 10:58', () => track(c(3), [pv('/register', view += 1)]));
  at('02-21 10:59', () => track(c(3), [named('/register', view, 'signup_start')]));
  at('02-21 11:00', async () => { who.F2 = await person({ at: new Date() }); });
  at('02-21 11:01', () => track(c(3), [pv('/workspace/[n]', view += 1)], { as: 'F2' }));
  at('02-21 11:05', () => track(c(3), [pv('/pricing', second)], { as: 'F2' }));
  at('02-28 10:59', () => site(who.F2)); // one minute before the seven days are over

  // Nobody of these may count: staff, a client of a customer, support, a white label address, a robot.
  at('02-12 10:00', async () => { who.K1 = await person({ at: new Date(), own: false }); await h.seat(who.D1.org._id, who.K1._id, 'client'); });
  at('02-12 11:00', async () => {
    for (let i = 0; i < 3; i++) await search('boss');
    await search('K1', { org: who.D1.org });
    await search('D1', { more: { user: { impersonatedBy: 'x' } } });
    await search('D1', { more: { user: { tenantOrgId: 'x' } } });
    await search('D1', { more: { role: 'client' } });
  });
  at('02-21 07:00', () => track(c(4), [pv('/', view += 1)], { o: { lp: '/' } }));
  at('02-21 07:01', () => track(c(4), [pv('/pricing', view += 1)], { as: 'boss' }));
  at('02-22 06:00', () => track(c(5), [pv('/login', view += 1)], { o: { lp: '/login' } }));
  at('02-22 06:01', () => track(c(5), [pv('/workspace/[n]', view += 1)], { as: 'K1' }));
  at('02-22 06:02', () => track(c(6), [pv('/pricing', view += 1)], { as: 'D1', claims: { impersonatedBy: String(h.id()) } }));
  at('02-22 06:03', () => track(c(7), [pv('/pricing', view += 1)], { ua: 'Googlebot/2.1', o: { lp: '/pricing' } }));

  // An account that is deleted again, with its browser.
  at('02-13 09:00', () => track(c(8), [pv('/', view += 1)], { o: { rh: 't.co', lp: '/' } }));
  at('02-13 09:30', async () => { who.C9 = await person({ at: new Date() }); });
  at('02-13 09:31', () => track(c(8), [pv('/workspace/[n]', view += 1)], { as: 'C9' }));
  at('02-13 10:00', async () => { await search('C9'); await site(who.C9); });
  at('03-01 12:00', async () => {
    await change('User', { _id: who.C9._id }, { status: 'deleted' });
    await model('Organization').deleteOne({ _id: who.C9.org._id });
    await service('purge').purgeInsights({ userId: who.C9._id, orgIds: [who.C9.org._id] });
  });

  // C8 owns two organizations, and M1 works in them.
  at('02-14 08:00', async () => { who.C8 = await person({ at: new Date(), onboarding: { businessType: 'marketing_agency', referralSources: ['youtube', 'google_search'] } }); });
  at('02-14 09:00', async () => { who.C8.text = await content(who.C8); });
  at('02-14 10:00', async () => {
    who.M1 = await person({ at: new Date(), own: false, joinedViaInvite: true, activeWorkspaceId: who.C8.ws._id });
    await h.seat(who.C8.org._id, who.M1._id);
  });
  at('02-15 09:00', () => change('Content', { _id: who.C8.text._id }, { score: 70, analyzedAt: new Date() }));
  at('02-15 10:00', () => credit(who.C8, who.M1));
  at('02-16 07:00', async () => { who.C8.second = await h.org(who.C8._id, { at: new Date(), personal: false }); });
  at('02-16 08:00', () => request('/api/workspace/1042/content', { as: 'M1', org: who.C8.org }));
  at('02-16 11:00', () => track(c(10), [pv('/settings/billing', view += 1)], { as: 'M1', o: { lp: '/settings/billing' } }));
  at('02-16 12:00', () => checkout(who.C8.second));
  at('02-16 12:05', () => pays(who.C8.second, { planId: 'agency-yearly', currentPeriodEnd: new Date(Date.now() + 365 * DAY) }));

  // Invited in January, own organization in February.
  at('01-20 09:00', async () => { who.C10 = await person({ at: new Date(), own: false, joinedViaInvite: true }); await h.seat(who.D1.org._id, who.C10._id); });
  at('02-24 09:00', () => h.org(who.C10._id, { at: new Date() }));

  // The last days: an email that was never confirmed, four new accounts, one in a trial.
  at('03-01 08:00', async () => { who.C6 = await person({ at: new Date(), verified: false }); });
  for (const i of [2, 3, 4, 5]) at('03-09 08:00', async () => { who[`C${i}`] = await person({ at: new Date() }); });
  at('03-10 11:00', async () => {
    who.C7 = await person({ at: new Date() });
    await h.sub(who.C7.org._id, { status: 'trialing', trialEndsAt: T('03-17 11:00'), payments: [[new Date(), 0]], createdAt: new Date() });
  });
  at('03-10 11:10', () => keyword(who.C7));

  // Keyword Research in February and March.
  for (const i of numbers(1, 21)) at('02-12 12:00', () => search(`D${i}`));
  at('02-12 12:01', () => search('D8'));
  at('02-13 12:00', async () => {
    for (let i = 0; i < 2; i++) await search('D1', { status: 500, ms: 5000 });
    for (const D of ['D2', 'D2', 'D3']) await search(D, { status: 402, code: 'INSUFFICIENT_CREDITS', ms: 10 });
    await search('D4', { status: 404 });
  });
  at('02-14 12:00', async () => { for (let i = 0; i < 5; i++) await request('/api/workspace/1042/keywords/detail', { as: 'D4', method: 'GET', ms: 50 }); });
  for (const i of numbers(1, 6)) at('02-19 12:00', () => search(`D${i}`)); // on the seventh day: again within a week
  at('02-20 12:00', () => search('D7')); // on the eighth day: not
  at('03-05 12:00', () => search('D22')); // too early to say
  at('02-18 12:00', async () => { for (let i = 0; i < 5; i++) await request('/api/auth/send-verification-code'); });

  // The jobs of every day: one hourly run after midnight, and the nightly one.
  for (let t = +T('01-10 00:50'); t < +NOW; t += DAY) plan.push([t, plan.length, jobs.hourly], [t + 185 * 60000, plan.length + 1, jobs.nightly]);
}

const get = async (path) => {
  const res = await fetch(`${base}/api/admin/insights${path}`, { headers: { Authorization: `Bearer ${token(boss)}` } });
  const body = await res.json();
  assert.equal(res.status, 200, `${path}: ${JSON.stringify(body)}`);
  return body;
};

before(async () => {
  await h.start();
  await h.reset();
  // Our days are not the days of the database, which would throw them away one time.
  await model('UsageEvent').collection.dropIndex('t_ttl_45d');
  await model('JourneyProfile').collection.dropIndex('journey_end');
  h.notice(h.RELEASE.RELEASED_AT, h.RELEASE.NOTICE_ENDS_AT);

  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/track', trackRoutes.readBody);
  app.use(express.json());
  app.use('/api/', featureUsage);
  app.use('/api/admin/insights', adminRoutes);
  app.use('/api/track', trackRoutes);
  const run = (req, res) => stub(req, res);
  const [workspace, auth] = [express.Router(), express.Router()];
  workspace.post('/:workspaceNumber/keywords/search', run);
  workspace.get('/:workspaceNumber/keywords/detail', run);
  workspace.post('/:workspaceNumber/content', run);
  auth.post('/send-verification-code', run);
  app.use('/api/workspace', workspace);
  app.use('/api/auth', auth);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;

  play();
  plan.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  mock.timers.enable({ apis: ['Date'], now: plan[0][0] });
  const { log } = console;
  console.log = () => {};
  try {
    for (let i = 0; i < plan.length; i++) {
      const [time, , act] = plan[i];
      if (time > Date.now()) mock.timers.setTime(time);
      await act();
      if (plan[i + 1]?.[0] !== time) await jobs.flush(); // the write of every 15 seconds
    }
    mock.timers.setTime(+NOW);
    await model('UsageEvent').deleteMany({ t: { $lt: new Date(+NOW - 45 * DAY) } }); // what the database does itself
    assert.equal(await jobs.hourly(), true);
  } finally { console.log = log; }
}, { timeout: 300000 });
after(async () => { mock.timers.reset(); server.close(); await h.db.disconnect(); });

// ─── What we counted by hand ─────────────────────────────────────

const table = (block, ...fields) => Object.fromEntries(block.steps.map((s) => [s.id, fields.map((f) => s[f])]));
const inTime = (block, when) => Object.fromEntries(block.steps.filter((s) => s.inTime).map((s) => [s.id, [s.inTime[when].share, s.inTime[when].of]]));
const biggest = (block) => block.steps.filter((s) => s.biggestLoss).map((s) => s.id);

describe('the funnel of the last 28 days', () => {
  let f;
  before(async () => { f = await get('/funnel?days=28'); });

  it('has whole days from 11 February to 10 March', () => {
    assert.deepEqual([f.range.from, f.range.to, f.previous.from, f.previous.to],
      ['2027-02-11T00:00:00.000Z', '2027-03-10T23:59:59.999Z', '2027-01-14T00:00:00.000Z', '2027-02-10T23:59:59.999Z']);
    assert.deepEqual([f.meta.rolledUpTo, f.meta.firstBrowserDay, f.meta.trackingOn, f.meta.paymentsLive], [NOW.toISOString(), '2027-01-18', true, false]);
  });

  it('counts 37 visitors', () => {
    assert.equal(f.visitors.total, 37); // 24 of a, 12 of b, and the shared computer
    assert.deepEqual(table(f.visitors, 'count', 'direct', 'running', 'lost', 'previousCount'), {
      visited: [37, 37, 0, 0, 30],
      interest: [23, 23, 4, 10, 22], // 6 + 4 of a, 12 of b, 1. Four came two days ago
      signup_start: [17, 17, 0, 6, 22],
      account: [13, 13, 0, 4, 22],
    });
    assert.deepEqual(table(f.visitors, 'shareOfPrevious', 'shareOfAll', 'medianHours'), {
      visited: [null, 1, null], interest: [0.622, 0.622, 0.1], signup_start: [0.739, 0.459, 0.1], account: [null, 0.351, 0.3],
    });
    assert.deepEqual(inTime(f.visitors, 'now'), { interest: [0.697, 33], signup_start: [0.739, 23], account: [null, 17] });
    assert.deepEqual(inTime(f.visitors, 'before'), { interest: [0.733, 30], signup_start: [1, 22], account: [1, 22] });
    assert.deepEqual(biggest(f.visitors), ['interest']);
  });

  it('counts 23 accounts', () => {
    assert.equal(f.accounts.total, 23); // B 12, F 2, C1 to C8 and C10
    assert.deepEqual(table(f.accounts, 'count', 'direct', 'running', 'lost', 'previousCount'), {
      account: [23, 23, 0, 0, 23],
      verified: [22, 22, 0, 1, 23], // C6
      setup: [16, 15, 4, 2, 19], // B12 skipped it. C2 to C5 have time, B11 and C10 left
      value: [14, 14, 1, 1, 14], // F2 has time, F1 left
      habit: [8, 8, 1, 5, 8], // C7 has time. B7, B8, B9, B12 and C1 left
      limit: [2, 2, 0, 0, 3],
      plans: [7, 7, 0, 0, 0],
      checkout: [7, 7, 1, 0, 8], // B10 tried it with a test key
      paid: [7, 7, 0, 0, 8],
      kept: [0, 0, 6, 1, 7], // B5 got the money back
    });
    assert.deepEqual(table(f.accounts, 'shareOfPrevious', 'shareOfAll', 'medianHours'), {
      account: [null, 1, null], verified: [0.957, 0.957, 0], setup: [0.727, 0.696, 24], value: [null, 0.609, 24], habit: [null, 0.348, 48.5],
      limit: [null, 0.087, 38.8], plans: [null, 0.304, 144], checkout: [null, 0.304, 48], paid: [null, 0.304, 0.1], kept: [null, 0, null],
    });
    assert.deepEqual(inTime(f.accounts, 'now'), { verified: [0.955, 22], setup: [null, 17], value: [null, 14], habit: [null, 13], checkout: [null, 0], paid: [null, 7], kept: [null, 0] });
    assert.deepEqual(inTime(f.accounts, 'before'), { verified: [1, 23], setup: [0.826, 23], value: [null, 19], habit: [null, 14], checkout: [null, 8], paid: [null, 8], kept: [null, 8] });
    assert.deepEqual(biggest(f.accounts), ['setup']);
  });

  it('says who is left out', () => {
    // E1 and M1 in a new browser, the second device of B1, the browser of staff, the client and the client's browser.
    assert.deepEqual(f.notes, { codesRequested: 5, inTrial: 1, members: 1, excluded: { returning: 2, device: 1, staff: 1, client: 2 } });
  });

  it('follows the filters', async () => {
    const n = async (q) => { const r = await get(`/funnel?days=28&${q}`); return [r.visitors && r.visitors.steps.map((s) => s.count), r.accounts.steps.map((s) => s.count)]; };
    assert.deepEqual(await n('channel=ai'), [[12, 12, 12, 12], [12, 12, 11, 11, 7, 2, 5, 6, 6, 0]]);
    assert.deepEqual(await n('device=desktop'), [[21, 11, 5, 1], [1, 1, 1, 0, 0, 0, 0, 0, 0, 0]]);
    assert.deepEqual(await n('plan=agency'), [null, [1, 1, 1, 1, 1, 0, 1, 1, 1, 0]]);
    assert.deepEqual(await n('tool=sitemap-checker'), [[12, 12, 12, 12], [12, 12, 11, 11, 7, 2, 5, 6, 6, 0]]);
  });
});

describe('the funnel of 60 days', () => {
  it('is the sum of both periods', async () => {
    const { visitors, accounts, notes } = await get('/funnel?days=60');
    assert.deepEqual(table(visitors, 'count', 'running', 'lost', 'shareOfPrevious', 'shareOfAll', 'medianHours', 'previousCount'), {
      visited: [67, 0, 0, null, 1, null, 0], interest: [45, 4, 18, 0.672, 0.672, 0.2, 0], signup_start: [39, 0, 6, 0.867, 0.582, 0.5, 0], account: [35, 0, 4, 0.897, 0.522, 0.5, 0],
    });
    assert.deepEqual(biggest(visitors), ['interest']);
    assert.deepEqual(table(accounts, 'count', 'running', 'lost', 'shareOfPrevious', 'shareOfAll', 'medianHours', 'previousCount'), {
      account: [46, 0, 0, null, 1, null, 2], verified: [45, 0, 1, 0.978, 0.978, 0, 2], setup: [35, 4, 6, 0.778, 0.761, 1, 0], value: [28, 1, 6, 0.8, 0.609, 2, 0],
      habit: [16, 1, 11, 0.571, 0.348, 70.3, 0], limit: [5, 0, 0, null, 0.109, 24, 0], plans: [7, 0, 0, null, 0.152, 144, 0],
      checkout: [15, 1, 0, null, 0.326, 48, 0], paid: [15, 0, 0, null, 0.326, 0.1, 0], kept: [7, 6, 2, null, 0.152, 720, 0],
    });
    assert.deepEqual(inTime(accounts, 'now'), { verified: [0.978, 45], setup: [0.825, 40], value: [0.818, 33], habit: [0.593, 27], checkout: [null, 8], paid: [null, 15], kept: [null, 8] });
    assert.deepEqual(biggest(accounts), ['habit']);
    assert.deepEqual([notes.members, notes.excluded], [1, { returning: 3, device: 1, staff: 1, client: 2 }]);
  });
});

describe('groups, weeks and accounts that stopped', () => {
  const groups = async (by, days = 28) => (await get(`/funnel/breakdown?days=${days}&by=${by}`)).rows
    .map((r) => [r.label, r.visitors, r.visitorsSignedUp, r.signUpShare, Object.values(r.counts).join(' '), r.paidShare]);

  it('by channel, first page, device and tool', async () => {
    assert.deepEqual(await groups('channel'), [
      ['AI assistant', 12, 12, null, '12 11 11 7 6 6 0', null], ['Newsletter', 1, 1, null, '1 1 0 0 0 0 0', null], ['Search', 14, 0, null, '0 0 0 0 0 0 0', null],
      ['Ads', 6, 0, null, '0 0 0 0 0 0 0', null], ['Direct', 4, 0, null, '0 0 0 0 0 0 0', null], ['Not known', null, null, null, '10 4 3 1 1 1 0', null],
    ]);
    assert.deepEqual(await groups('landing'), [
      ['/tools/sitemap-checker', 12, 12, null, '12 11 11 7 6 6 0', null], ['/', 19, 1, null, '1 1 0 0 0 0 0', null],
      ['/blog/seo-retainer', 6, 0, null, '0 0 0 0 0 0 0', null], ['Not known', null, null, null, '10 4 3 1 1 1 0', null],
    ]);
    assert.deepEqual(await groups('device'), [
      ['Phone', 12, 12, null, '12 11 11 7 6 6 0', null], ['Desktop', 21, 1, 0.048, '1 1 0 0 0 0 0', null], ['Tablet', 4, 0, null, '0 0 0 0 0 0 0', null],
      ['Not known', null, null, null, '10 4 3 1 1 1 0', null],
    ]);
    assert.deepEqual(await groups('tool'), [['Sitemap checker', 12, 12, null, '12 11 11 7 6 6 0', null], ['No tool or not known', 25, 1, 0.04, '11 5 3 1 1 1 0', null]]);
  });

  it('by first feature, plan and answers', async () => {
    assert.deepEqual(await groups('feature'), [
      ['Keyword Research', null, null, null, '8 8 8 7 6 6 0', null], ['Content editor', null, null, null, '4 4 4 1 1 1 0', null], ['AI Audits', null, null, null, '1 1 1 0 0 0 0', null],
      ['Sitemap crawler', null, null, null, '1 1 1 0 0 0 0', null], ['None yet', null, null, null, '9 2 0 0 0 0 0', null],
    ]);
    assert.deepEqual(await groups('plan'), [['Free', null, null, null, '15 8 6 1 1 1 0', null], ['Standard', null, null, null, '7 7 7 6 5 5 0', null], ['Agency', null, null, null, '1 1 1 1 1 1 0', null]]);
    assert.deepEqual(await groups('businessType'), [['Marketing / SEO Agency', null, null, null, '2 2 2 1 1 1 0', null], ['Not answered', null, null, null, '21 14 12 7 6 6 0', 0.286]]);
    assert.deepEqual((await groups('referral')).map((r) => [r[0], r[4]]), [['Google Search', '1 1 1 1 1 1 0'], ['Youtube', '1 1 1 1 1 1 0'], ['Not answered', '22 15 13 7 6 6 0']]);
  });

  it('by the week of sign-up', async () => {
    const { rows } = await get('/funnel/cohorts?weeks=8');
    const open = (r) => Object.keys(r.running).filter((k) => r.running[k]).join(' ');
    assert.deepEqual(rows.map((r) => [r.week, Object.values(r.counts).join(' '), open(r)]), [
      ['2027-01-18', '22 18 14 8 8 8 7', ''], ['2027-01-25', '0 0 0 0 0 0 0', ''], ['2027-02-01', '0 0 0 0 0 0 0', ''],
      ['2027-02-08', '3 3 2 1 1 1 0', 'kept'], // C0, C1 and C8
      ['2027-02-15', '14 13 11 7 6 6 0', 'value checkout kept'],
      ['2027-02-22', '1 0 0 0 0 0 0', ''], ['2027-03-01', '1 0 0 0 0 0 0', ''],
      ['2027-03-08', '5 1 1 0 0 0 0', 'setup habit'],
    ]);
  });

  it('the accounts at every step', async () => {
    const names = new Map(Object.entries(who).map(([name, x]) => [x.number, name]));
    const at = async (step, state = 'all') => (await get(`/funnel/stuck?days=28&step=${step}&state=${state}&limit=100`)).rows.map((r) => names.get(r.account)).sort().join(' ');
    assert.equal(await at('setup'), 'B11 C10 C2 C3 C4 C5');
    assert.equal(await at('setup', 'lost'), 'B11 C10');
    assert.equal(await at('value'), 'F1 F2');
    assert.equal(await at('value', 'running'), 'F2');
    assert.equal(await at('habit', 'lost'), 'B12 B7 B8 B9 C1');
    assert.equal(await at('habit', 'running'), 'C7');
    assert.equal(await at('checkout'), 'B10');
    assert.equal(await at('paid'), '');
    assert.equal(await at('kept', 'running'), 'B1 B2 B3 B4 B6 C8');
    assert.equal(await at('kept', 'lost'), 'B5');
    const { rows: [first] } = await get('/funnel/stuck?days=28&step=habit&state=running');
    assert.deepEqual([first.createdAt, first.reachedAt, first.plan, first.firstFeature, first.channel], ['2027-03-10T11:00:00.000Z', '2027-03-10T11:10:00.000Z', 'standard', 'keyword-research', null]);
    const b11 = (await get('/funnel/stuck?days=28&step=setup&state=lost')).rows.find((r) => r.account === who.B11.number);
    assert.deepEqual([b11.lastActiveDay, b11.channel, b11.plan, b11.reachedAt], ['2027-02-20', 'ai', 'free', '2027-02-19T09:30:00.000Z']);
  });
});

describe('the sources', () => {
  const rows = async (by) => (await get(`/sources?days=28&by=${by}`)).rows
    .map((r) => [r.label, r.visitors, r.visitorsSignedUp, r.signUpShare, r.accounts, r.firstValue, r.paid, r.paidShare, r.paying, r.moneyPerMonth]);

  it('have the money of today', async () => {
    assert.deepEqual(await rows('channel'), [
      ['AI assistant', 12, 12, null, 12, 11, 6, null, 5, 145], // five times $29: B5 got the money back
      ['Newsletter', 1, 1, null, 1, 0, 0, null, 0, 0], ['Search', 14, 0, null, 0, 0, 0, null, 0, 0], ['Ads', 6, 0, null, 0, 0, 0, null, 0, 0], ['Direct', 4, 0, null, 0, 0, 0, null, 0, 0],
      ['Not known', null, null, null, 10, 3, 1, null, 1, 249], // Agency, $2,990 a year
    ]);
    assert.deepEqual((await get('/sources?days=28')).sum, { visitors: 37, accounts: 23, firstValue: 14, paid: 7, paying: 6, moneyPerMonth: 394 });
    assert.deepEqual((await get('/sources?days=60')).sum, { visitors: 67, accounts: 46, firstValue: 28, paid: 15, paying: 12, moneyPerMonth: 568 }); // D1 to D5 and D8 more
  });

  it('by campaign, first page and website', async () => {
    assert.deepEqual(await rows('campaign'), [
      ['december', 1, 1, null, 1, 0, 0, null, 0, 0], ['spring', 6, 0, null, 0, 0, 0, null, 0, 0], ['No campaign or not known', 30, 12, 0.4, 22, 14, 7, 0.318, 6, 394],
    ]);
    assert.deepEqual((await rows('landing')).map((r) => r.slice(0, 5)), [['/tools/sitemap-checker', 12, 12, null, 12], ['/', 19, 1, null, 1], ['/blog/seo-retainer', 6, 0, null, 0], ['Not known', null, null, null, 10]]);
    assert.deepEqual((await rows('referrer')).map((r) => r.slice(0, 5)), [['chatgpt.com', 12, 12, null, 12], ['www.google.com', 20, 0, 0, 0], ['No referrer or not known', 5, 1, null, 11]]);
  });
});

describe('the features', () => {
  const few = (of) => ({ share: null, of });

  it('Keyword Research, in every number', async () => {
    const list = await get('/features?days=28');
    // Who did something: D1 to D22, E1, B1 to B6, and the first organization of C8.
    // Who pays today: D1 to D5, D8, B1 to B4, B6 and C8. Their second organization is not a second account here.
    assert.deepEqual([list.activeAccounts, list.payingAccounts, list.rows[0].key, list.rows[1].key], [30, 12, 'keyword-research', 'editor']);
    const { points, ...row } = list.rows[0];
    assert.deepEqual(row, {
      key: 'keyword-research', name: 'Keyword Research', area: 'research', plan: 'all',
      openedPeople: 6, people: 23, accounts: 23, times: 41, signedOutTimes: 0, previousTimes: 23,
      successShare: 0.947, errors: 2, limits: 3, limitPeople: 2, medianSeconds: 0.2,
      again7: { share: 0.273, of: 22 }, week4: { share: 0.955, of: 22 }, freePeople: 16, paidPeople: 7,
      payShare: { users: { share: 0.261, of: 23 }, others: few(7) },
    });
    assert.deepEqual(points, [0, 22, 5, 6, 0, 0, 0, 0, 6, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0]);

    const { feature, actions, plans } = await get('/features/keyword-research?days=28');
    assert.deepEqual(feature, list.rows[0]);
    assert.deepEqual(actions.map((x) => [x.key, x.people, x.times, x.ok, x.limits, x.errors, x.successShare, x.medianSeconds]), [
      ['search', 23, 36, 31, 3, 2, 0.939, 0.2], ['detail', 1, 5, 5, 0, 0, null, 0.1], ['history', 0, 0, 0, 0, 0, null, null],
    ]);
    assert.deepEqual(plans, [{ plan: 'free', people: 16, times: 17 }, { plan: 'standard', people: 7, times: 24 }, { plan: 'professional', people: 0, times: 0 }, { plan: 'agency', people: 0, times: 0 }]);
  });

  it('the others', async () => {
    const { rows } = await get('/features?days=28');
    const pick = (key) => { const r = rows.find((x) => x.key === key); return [r.openedPeople, r.people, r.accounts, r.times, r.signedOutTimes, r.limits, r.limitPeople, r.payShare.users, r.payShare.others]; };
    assert.deepEqual(pick('editor'), [0, 7, 7, 8, 0, 1, 1, few(7), { share: 0.261, of: 23 }]);
    assert.deepEqual(pick('account'), [0, 0, 0, 5, 5, 0, 0, few(0), { share: 0.4, of: 30 }]);
    assert.deepEqual(pick('billing').slice(0, 2), [5, 0]);
    assert.deepEqual(pick('workspaces').slice(0, 2), [15, 0]);
    assert.deepEqual(pick('free-tools').slice(0, 2), [12, 0]);
  });
});

describe('the buttons', () => {
  it('and how often every page was opened', async () => {
    const { rows } = await get('/buttons/pages?days=28');
    assert.deepEqual(rows.map((r) => [r.page, r.views, r.people, r.clicks]), [
      ['/pricing', 39, 38, 59], // on 21 February one visitor came signed out and signed in: one person
      ['/', 22, 22, 0], ['/register', 18, 17, 12], ['/workspace/[n]', 17, 16, 0], ['/tools/sitemap-checker', 12, 12, 0],
      ['/blog/seo-retainer', 6, 6, 0], ['/workspace/[n]/keyword-research', 6, 6, 0], ['/settings/billing', 5, 5, 0], ['/login', 1, 1, 0],
    ]);
  });

  it('of the page with the prices', async () => {
    const x = await get('/buttons?days=28&page=/pricing');
    assert.deepEqual(x.stats, { views: 39, people: 38, clicks: 59, activeSeconds: 40, scrollShare: 0.8, previousViews: 22 });
    assert.equal(x.peopleFrom, '2027-02-11T00:00:00.000Z');
    assert.deepEqual(x.rows.map((r) => [r.label, r.clicks, r.people, r.viewShare, r.previousClicks, r.laterPaid.share, r.laterPaid.of, r.rage, r.dead.share, r.dead.of]), [
      ['Yearly', 23, 22, 0.564, 0, 0.273, 22, 0, 0.087, 23], // B1 to B6 paid six days later
      ['Compare all features', 22, 22, 0.564, 0, 0.091, 22, 0, null, 0], // B1 to B4 had paid before
      ['Start free trial', 10, 8, 0.231, 22, null, 8, 1, null, 5],
      ['(own text)', 3, 1, 0.026, 0, null, 1, 0, null, 0],
      ['pricing-agency', 1, 1, 0.026, 0, null, 1, 0, null, 0],
    ]);
    const days = (r) => Object.fromEntries(r.points.map((n, i) => [new Date(+T('02-11 00:00') + i * DAY).toISOString().slice(5, 10), n]).filter(([, n]) => n));
    assert.deepEqual(x.rows.map(days), [
      { '02-18': 11, '02-19': 12 }, { '02-16': 6, '02-17': 4, '02-19': 8, '03-01': 4 }, { '02-16': 6, '02-18': 2, '02-19': 1, '02-21': 1 }, { '02-20': 3 }, { '03-01': 1 },
    ]);
    assert.deepEqual(x.clicked, ['Yearly', 'Compare all features', 'Start free trial', '@pricing-agency']);
    assert.deepEqual(x.forms, [{ form: NEWS, started: 3, sent: 2, failed: 2, fields: [{ field: 'Email address', failed: 2 }] }]);
  });

  it('of phones only, and over 60 days', async () => {
    const phone = await get('/buttons?days=28&page=/pricing&device=phone');
    assert.deepEqual([phone.stats.views, phone.stats.people, phone.stats.clicks, phone.rows.map((r) => [r.label, r.clicks, r.people])],
      [17, 17, 28, [['Compare all features', 12, 12], ['Yearly', 12, 12], ['(own text)', 3, 1], ['pricing-agency', 1, 1]]]);
    const long = await get('/buttons?days=60&page=/pricing');
    assert.deepEqual([long.stats.views, long.stats.people, long.stats.clicks, long.peopleFrom], [61, 60, 81, '2027-01-25T00:00:00.000Z']);
    const start = long.rows.find((r) => r.label === 'Start free trial');
    assert.deepEqual([start.clicks, start.people, start.viewShare], [32, 8, 0.508], 'the people of January are gone after 45 days, their clicks are not');
  });
});
