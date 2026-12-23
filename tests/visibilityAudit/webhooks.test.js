'use strict';
/**
 * The webhook queue (aud/SPEC.md section 4, D18): the flat body with every
 * key, the signature, one row per event, the retry times, the pauses, and what
 * the agency can do from the list. In-memory MongoDB, fake sender and clock.
 */
const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { oid, setBrand, restoreBrand, seedAgency, seedLead, seedAudit, RESULT } = require('./helpers/comms');
const { connect, clear, disconnect } = require('../helpers/memoryMongo');
const Organization = require('../../src/models/Organization');
const VisibilityAuditDelivery = require('../../src/models/VisibilityAuditDelivery');
const VisibilityAuditPage = require('../../src/models/VisibilityAuditPage');
const tierService = require('../../src/services/tierService');
const webhooks = require('../../src/services/visibilityAudit/webhooks');

const MINUTE = 60 * 1000;
const T0 = Date.parse('2026-12-10T10:00:00Z');
const URL_ = 'https://hooks.example.com/in';
const real = { getOrgTierConfig: tierService.getOrgTierConfig, error: console.error };
let clock;
let answer;
let posts;
let world;
let secret;

const row = (filter = {}) => VisibilityAuditDelivery.findOne(filter).lean();
const hook = async () => (await VisibilityAuditPage.findById(world.page._id).lean()).webhook;
const enqueue = async (event = 'report.ready') => {
  const lead = await seedLead(world.org._id);
  const { audit, token } = await seedAudit(lead);
  return { lead, audit, token, row: await webhooks.enqueue({ orgId: world.org._id, event, lead, audit }) };
};

before(async () => {
  await connect();
  await VisibilityAuditDelivery.syncIndexes();
}, { timeout: 180000 });
after(async () => {
  restoreBrand();
  tierService.getOrgTierConfig = real.getOrgTierConfig;
  await disconnect();
});

beforeEach(async () => {
  await clear();
  setBrand('full');
  tierService.getOrgTierConfig = async () => ({ tier: 'agency', config: { custom: { whiteLabel: true, visibilityAuditPage: true, brandedReports: true } } });
  clock = T0;
  posts = [];
  answer = { ok: true, status: 200, reason: null, gone: false };
  const made = webhooks.createSecret();
  secret = made.secret;
  world = await seedAgency({ page: { webhook: { url: URL_, enabled: true, secretEnc: made.secretEnc } } });
  webhooks.__setTestDeps({
    now: () => clock,
    autoKick: false,
    post: async (url, { headers, body }) => {
      posts.push({ url, headers, body });
      return typeof answer === 'function' ? answer(posts.length) : answer;
    },
  });
});
afterEach(() => {
  webhooks.__resetTestDeps();
  console.error = real.error;
});

const FAIL = { ok: false, status: 500, reason: 'The address answered 500.', gone: false };

describe('the body', () => {
  const KEYS = [
    'event', 'event_id', 'occurred_at', 'lead_id', 'source', 'website', 'business_name', 'service', 'area', 'country',
    'email', 'first_name', 'phone', 'marketing_consent', 'status', 'score', 'named_answers', 'total_answers', 'level',
    'top_competitor', 'top_competitor_answers', 'top_fix', 'report_url', 'customer_value', 'currency',
    'utm_source', 'utm_medium', 'utm_campaign',
  ];

  test('is flat and always has every key, also when nothing is known', () => {
    const body = webhooks.buildPayload({ event: 'lead.created', eventId: 'evt_1', occurredAt: T0 });
    assert.deepEqual(Object.keys(body), KEYS);
    for (const [k, v] of Object.entries(body)) assert.ok(v === null || typeof v !== 'object', k);
    assert.equal(body.email, null);
    assert.equal(body.marketing_consent, false);
  });

  test('carries the lead, the result and a link on the agency host', async () => {
    const { lead, token, row: r } = await enqueue();
    assert.deepEqual(Object.keys(r.payload), KEYS);
    assert.equal(r.payload.lead_id, String(lead._id));
    assert.equal(r.payload.website, 'https://riverside-plumbing.test');
    assert.equal(r.payload.first_name, 'Dana');
    assert.deepEqual([r.payload.score, r.payload.named_answers, r.payload.total_answers, r.payload.level], [6, 2, 36, 'rarely']);
    assert.deepEqual([r.payload.top_competitor, r.payload.top_competitor_answers], ['Radiant Plumbing', 19]);
    assert.equal(r.payload.report_url, `https://app.northwind.test/audit/r/${token}`);
    assert.doesNotMatch(JSON.stringify(r.payload), /suparank/i);
  });

  // T24: the email and the webhook named "Once Plumbing", a name the report left out.
  test('a rival that the report does not list is never the top rival', async () => {
    const lead = await seedLead(world.org._id);
    const row = (name, named, listed) => ({ name, named, listed });
    const result = {
      ...RESULT, rivals: [], rivalsAll: [row('Radiant Plumbing', 19, true), row('Once Plumbing', 1, false)],
    };
    const { audit } = await seedAudit(lead, { result, edits: { hiddenRivals: ['Radiant Plumbing'] } });
    const r = await webhooks.enqueue({ orgId: world.org._id, event: 'report.ready', lead, audit });
    assert.deepEqual([r.payload.top_competitor, r.payload.top_competitor_answers], [null, null]);
  });

  test('a rival the agency hid is not the top rival, and a turned off report has no link', async () => {
    const lead = await seedLead(world.org._id);
    const { audit } = await seedAudit(lead, { edits: { hiddenRivals: ['radiant plumbing'] }, revokedAt: new Date() });
    const r = await webhooks.enqueue({ orgId: world.org._id, event: 'report.ready', lead, audit });
    assert.deepEqual([r.payload.top_competitor, r.payload.top_competitor_answers], ['ABC Home', 11]);
    assert.equal(r.payload.report_url, null);
  });
});

describe('sending', () => {
  test('signs timestamp.body with the secret that was shown once', async () => {
    await enqueue();
    assert.equal(await webhooks.drain(), 1);
    const [{ url, headers, body }] = posts;
    assert.equal(url, URL_);
    const expected = crypto.createHmac('sha256', secret).update(`${T0 / 1000}.${body}`).digest('hex');
    assert.equal(headers['x-webhook-timestamp'], String(T0 / 1000));
    assert.equal(headers['x-webhook-signature'], `v1=${expected}`);
    assert.equal(headers['x-webhook-id'], JSON.parse(body).event_id);
    const r = await row();
    assert.deepEqual([r.state, r.httpStatus, r.attempts, r.reason], ['sent', 200, 1, null]);
    assert.doesNotMatch((await hook()).secretEnc, /whsec_/);
  });

  test('the same thing that happened is stored once; a view counts once a day', async () => {
    const { lead, audit } = await enqueue('report.viewed');
    const again = () => webhooks.enqueue({ orgId: world.org._id, event: 'report.viewed', lead, audit });
    assert.equal(await again(), null);
    clock += 24 * 60 * MINUTE;
    assert.ok(await again());
    assert.equal(await VisibilityAuditDelivery.countDocuments(), 2);
  });

  test('is silent without an address, while off, and on a plan without a public page', async () => {
    await VisibilityAuditPage.updateOne({ _id: world.page._id }, { $set: { 'webhook.enabled': false } });
    assert.equal((await enqueue()).row, null);
    await VisibilityAuditPage.updateOne({ _id: world.page._id }, { $set: { 'webhook.enabled': true, 'webhook.url': null } });
    assert.equal((await enqueue()).row, null);
    await VisibilityAuditPage.updateOne({ _id: world.page._id }, { $set: { 'webhook.url': URL_ } });
    tierService.getOrgTierConfig = async () => ({ tier: 'standard', config: { custom: {} } });
    assert.equal((await enqueue()).row, null);
    assert.equal(await VisibilityAuditDelivery.countDocuments(), 0);
  });

  test('a failed plan lookup does not lose the event', async () => {
    console.error = () => {};
    tierService.getOrgTierConfig = async () => { throw new Error('down'); };
    assert.ok((await enqueue()).row);
  });

  test('retries after 1 min, 5 min, 30 min, 2 h and 12 h with the same id, then fails', async () => {
    answer = FAIL;
    await enqueue();
    const waits = [];
    for (let i = 0; i < 5; i += 1) {
      await webhooks.drain();
      const r = await row();
      assert.equal(r.state, 'pending');
      waits.push((r.runAt.getTime() - clock) / MINUTE);
      clock = r.runAt.getTime() - 1;
      await webhooks.drain();
      assert.equal(posts.length, i + 1, 'not before its time');
      clock += 1;
    }
    assert.deepEqual(waits, [1, 5, 30, 120, 720]);
    await webhooks.drain();
    const r = await row();
    assert.deepEqual([r.state, r.attempts, r.httpStatus], ['failed', 6, 500]);
    assert.equal(new Set(posts.map((p) => p.headers['x-webhook-id'])).size, 1);
    assert.equal(new Set(posts.map((p) => p.body)).size, 1);
    assert.equal((await hook()).failures, 1, 'one failed event, not six');
  });

  test('a send that was lost in a crash is sent again', async () => {
    await enqueue();
    await VisibilityAuditDelivery.updateOne({}, { $set: { state: 'sending', claimedAt: new Date(clock), attempts: 1 } });
    await webhooks.drain();
    assert.equal(posts.length, 0, 'someone may still be sending it');
    clock += 2 * MINUTE;
    await webhooks.drain();
    assert.equal(posts.length, 1);
    assert.equal((await row()).state, 'sent');
  });

  // W9: a stored event was sent up to 15 hours after a suspension or a downgrade.
  test('a waiting event is not sent once the account is suspended or the plan has no webhook', async () => {
    const agencyPlan = tierService.getOrgTierConfig;
    const { row: first } = await enqueue();
    tierService.getOrgTierConfig = async () => ({ tier: 'free', config: { custom: {} } });
    await webhooks.drain();
    assert.equal(posts.length, 0);
    let r = await row({ _id: first._id });
    assert.deepEqual([r.state, r.reason], ['failed', 'Your plan does not include webhooks.']);
    await assert.rejects(webhooks.retry(world.org._id, first._id), (e) => e.status === 403);

    tierService.getOrgTierConfig = agencyPlan;
    const { row: second } = await enqueue();
    await Organization.updateOne({ _id: world.org._id }, { $set: { lifecycleStatus: 'suspended' } });
    await webhooks.drain();
    assert.equal(posts.length, 0);
    r = await row({ _id: second._id });
    assert.deepEqual([r.state, r.reason], ['failed', 'The account is not active.']);
    assert.equal((await hook()).failures, 0, 'the address did nothing wrong');

    await Organization.updateOne({ _id: world.org._id }, { $set: { lifecycleStatus: 'active' } });
    assert.equal((await webhooks.retry(world.org._id, second._id)).state, 'sent', 'the agency can send it when it is back');
  });

  test('many events and two workers send each one once', async () => {
    for (let i = 0; i < 12; i += 1) await enqueue();
    await Promise.all([webhooks.drain(), webhooks.drain()]);
    assert.equal(posts.length, 12);
    assert.equal(new Set(posts.map((p) => p.headers['x-webhook-id'])).size, 12);
  });
});

describe('pauses', () => {
  test('410 pauses at once; later events are kept, not sent', async () => {
    answer = { ok: false, status: 410, reason: 'The address is gone (410).', gone: true };
    await enqueue();
    await webhooks.drain();
    assert.equal((await hook()).pausedReason, 'gone');
    assert.equal((await row()).state, 'failed');
    const { row: next } = await enqueue();
    assert.deepEqual([next.state, next.reason], ['failed', 'The webhook is paused.']);
    await webhooks.drain();
    assert.equal(posts.length, 1);
  });

  test('10 failed events in a row pause it, and a success in between starts again', async () => {
    const failOne = async () => {
      const { row: r } = await enqueue();
      await VisibilityAuditDelivery.updateOne({ _id: r._id }, { $set: { attempts: 5 } });
      await webhooks.drain();
    };
    answer = FAIL;
    for (let i = 0; i < 9; i += 1) await failOne();
    assert.deepEqual([(await hook()).failures, (await hook()).pausedReason], [9, null]);
    answer = { ok: true, status: 200, reason: null, gone: false };
    await enqueue();
    await webhooks.drain();
    assert.equal((await hook()).failures, 0);
    answer = FAIL;
    for (let i = 0; i < 10; i += 1) await failOne();
    assert.deepEqual([(await hook()).failures, (await hook()).pausedReason], [10, 'failing']);
  });

  test('an answer about an old address says nothing about the new one', async () => {
    await enqueue();
    answer = async () => {
      await VisibilityAuditPage.updateOne({ _id: world.page._id }, { $set: { 'webhook.url': 'https://new.example.com/in' } });
      return { ok: false, status: 410, reason: 'The address is gone (410).', gone: true };
    };
    const { post } = { post: async () => answer() };
    webhooks.__setTestDeps({ post });
    await webhooks.drain();
    assert.equal((await hook()).pausedReason, null);
  });
});

describe('what the agency can do', () => {
  test('Send test works while the hook is off, fills every field and never retries', async () => {
    await VisibilityAuditPage.updateOne({ _id: world.page._id }, { $set: { 'webhook.enabled': false } });
    const d = await webhooks.sendTest(world.page);
    assert.deepEqual([d.event, d.state, d.httpStatus, d.attempts], ['test', 'sent', 200, 1]);
    for (const [k, v] of Object.entries(JSON.parse(posts[0].body))) assert.notEqual(v, null, k);
    answer = FAIL;
    const bad = await webhooks.sendTest(world.page);
    assert.deepEqual([bad.state, bad.reason], ['failed', 'The address answered 500.']);
    assert.equal((await hook()).failures, 0, 'a test is not a failed event');
  });

  test('a test that works ends the pause', async () => {
    await VisibilityAuditPage.updateOne({ _id: world.page._id }, { $set: { 'webhook.pausedReason': 'failing', 'webhook.failures': 10 } });
    await webhooks.sendTest(world.page);
    assert.deepEqual([(await hook()).pausedReason, (await hook()).failures], [null, 0]);
  });

  test('Retry sends a failed event with its own id; not twice, not another agency, not without an address', async () => {
    const { row: r } = await enqueue();
    await VisibilityAuditDelivery.updateOne({ _id: r._id }, { $set: { state: 'failed', attempts: 6 } });
    assert.equal(await webhooks.retry(oid(), r._id).catch((e) => e.code), 'NO_WEBHOOK');
    const other = await seedAgency({ page: { webhook: { url: URL_, enabled: true } } });
    assert.equal(await webhooks.retry(other.org._id, r._id), null);
    const d = await webhooks.retry(world.org._id, r._id);
    assert.deepEqual([d.state, d.attempts], ['sent', 7]);
    assert.equal(posts[0].headers['x-webhook-id'], r.eventId);
    await assert.rejects(webhooks.retry(world.org._id, r._id), (e) => e.status === 409 && e.code === 'ALREADY_SENT');
    assert.equal(posts.length, 1);
  });

  test('a failed Retry of a waiting event keeps its later tries', async () => {
    const { row: r } = await enqueue();
    answer = FAIL;
    const d = await webhooks.retry(world.org._id, r._id);
    assert.equal(d.state, 'pending');
  });

  test('the list has the last 20, newest first, and no payload', async () => {
    for (let i = 0; i < 22; i += 1) await enqueue();
    const list = await webhooks.list(world.org._id);
    assert.equal(list.length, 20);
    assert.deepEqual(Object.keys(list[0]).sort(), ['attempts', 'createdAt', 'event', 'httpStatus', 'id', 'reason', 'sentAt', 'state']);
    assert.ok(list[0].createdAt >= list[19].createdAt);
    assert.deepEqual(await webhooks.list(oid()), []);
  });
});
