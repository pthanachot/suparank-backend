'use strict';
/**
 * Bot protection and typed input (aud/SPEC.md D7, section 4): the proof works
 * once, for its page, inside its time; the form and the agency's dialog accept
 * and refuse the same things with the field to mark.
 */
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.REPORT_UNSUBSCRIBE_SECRET = 'proof-test-secret';
const db = require('../aiTracker/helpers/db');
const PublicToolUsage = require('../../src/models/PublicToolUsage');
const { issueChallenge, verifyProof, MAX_NUMBER } = require('../../src/services/visibilityAudit/proof');
const { readInput, readContact, readConsent, readAttribution } = require('../../src/services/visibilityAudit/input');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const T0 = Date.parse('2026-12-10T10:00:00Z');
const IN_TIME = T0 + 5000;

/** What the browser does. */
function solve(c) {
  for (let n = 0; n <= c.max; n += 1) {
    if (sha256(c.salt + n) === c.challenge) return { salt: c.salt, n, expiresAt: c.expiresAt, signature: c.signature };
  }
  throw new Error('no solution');
}
const solved = (slug = 'acme') => solve(issueChallenge(slug, { now: T0, max: 200 }));

describe('proof of work', () => {
  before(async () => { await db.connect(); await PublicToolUsage.syncIndexes(); }, { timeout: 180000 });
  after(db.disconnect);
  beforeEach(db.clear);

  test('the challenge has the shape of the contract and hides the number', () => {
    const c = issueChallenge('acme', { now: T0 });
    assert.deepEqual(Object.keys(c).sort(), ['challenge', 'expiresAt', 'max', 'salt', 'signature']);
    assert.match(c.challenge, /^[0-9a-f]{64}$/);
    assert.equal(c.max, MAX_NUMBER);
    assert.equal(c.expiresAt, '2026-12-10T10:10:00.000Z');
    assert.notEqual(c.salt, issueChallenge('acme').salt);
  });

  test('works once', async () => {
    const proof = solved();
    assert.deepEqual(await verifyProof('acme', proof, { now: IN_TIME }), { ok: true });
    assert.deepEqual(await verifyProof('acme', proof, { now: IN_TIME }), { ok: false, code: 'PROOF_USED' });
  });

  test('two requests at once with one proof: one gets in', async () => {
    const proof = solved();
    const all = await Promise.all([1, 2, 3, 4].map(() => verifyProof('acme', proof, { now: IN_TIME })));
    assert.equal(all.filter((r) => r.ok).length, 1);
    assert.equal(all.filter((r) => r.code === 'PROOF_USED').length, 3);
  });

  test('not after 10 minutes, not within 2 seconds', async () => {
    assert.equal((await verifyProof('acme', solved(), { now: T0 + 10 * 60 * 1000 })).code, 'PROOF_EXPIRED');
    assert.equal((await verifyProof('acme', solved(), { now: T0 + 1500 })).code, 'PROOF_TOO_FAST');
    assert.equal(await PublicToolUsage.countDocuments(), 0, 'a refused proof is not used up');
  });

  test('only for its page, with its number, time and signature', async () => {
    const proof = solved();
    const bad = [
      ['other-page', proof],
      ['acme', { ...proof, n: proof.n + 1 }],
      ['acme', { ...proof, expiresAt: '2027-12-10T10:10:00.000Z' }],
      ['acme', { ...proof, signature: 'f'.repeat(64) }],
      ['acme', { ...proof, signature: 'short' }],
      ['acme', { ...proof, salt: `${proof.salt}0` }],
      ['acme', { ...proof, n: String(proof.n) }],
      ['acme', { ...proof, n: MAX_NUMBER + 1 }],
      ['acme', { ...proof, n: -1 }],
      ['acme', { ...proof, salt: { $ne: null } }],
      ['acme', null], ['acme', 'x'], ['acme', undefined], ['acme', {}],
    ];
    for (const [slug, p] of bad) assert.deepEqual(await verifyProof(slug, p, { now: IN_TIME }), { ok: false, code: 'PROOF_INVALID' }, JSON.stringify(p));
    assert.equal((await verifyProof('acme', proof, { now: IN_TIME })).ok, true);
  });

  test('the store is down: it throws, nobody gets in', async () => {
    const real = PublicToolUsage.create;
    PublicToolUsage.create = async () => { throw new Error('no primary'); };
    try { await assert.rejects(verifyProof('acme', solved(), { now: IN_TIME }), /no primary/); } finally { PublicToolUsage.create = real; }
  });
});

describe('input', () => {
  const base = { website: 'smithplumbing.com', service: 'plumber', area: 'Austin', countryCode: 'US' };
  const form = (over) => readInput({ ...base, ...over }, { source: 'form' });
  const refused = (fn, field, what) => assert.throws(fn, (err) => {
    assert.deepEqual([err.status, err.code, err.field], [400, 'VALIDATION', field], what);
    assert.ok(!/suparank/i.test(err.message), 'no platform name for a prospect');
    assert.ok(!/[\u2013\u2014]/.test(err.message));
    return true;
  }, what);

  test('a website however it is typed', () => {
    for (const website of ['smithplumbing.com', 'WWW.SmithPlumbing.com/', 'https://www.smithplumbing.com/contact?a=b', ' http://smithplumbing.com:8080 ']) {
      assert.equal(form({ website }).host, 'smithplumbing.com', website);
    }
    assert.equal(form({ website: 'b\u00fccher.de' }).host, 'xn--bcher-kva.de');
    assert.equal(form({ website: 'shop.smith.co.uk' }).host, 'shop.smith.co.uk');
    assert.equal(readInput({ ...base, website: undefined, host: 'a.com' }).host, 'a.com');
  });

  test('what is not a business website', () => {
    for (const website of ['', null, 42, 'smith plumbing', 'dana@smithplumbing.com', 'https://dana@smithplumbing.com', 'localhost', '127.0.0.1', 'http://10.0.0.1/x', '[::1]',
      'printer.local', 'db.internal', 'co.uk', 'com', 'javascript:alert(1)', 'a.com/<script>', 'https://www.facebook.com/smith', 'yelp.com/biz/smith', 'app.suparank.ai', 'x'.repeat(300)]) {
      refused(() => form({ website }), 'website', String(website));
    }
  });

  test('service, area and country', () => {
    assert.equal(form({ service: '  emergency \n plumber ' }).service, 'emergency plumber');
    assert.equal(form({ service: 'plumber \u2014 24/7' }).service, 'plumber - 24/7');
    assert.equal(form({ service: '\u0e0a\u0e48\u0e32\u0e07\u0e1b\u0e23\u0e30\u0e1b\u0e32' }).service, '\u0e0a\u0e48\u0e32\u0e07\u0e1b\u0e23\u0e30\u0e1b\u0e32');
    for (const service of ['', 'x', '123', 'x'.repeat(81), 'see https://spam.example', 'mail a@b.com', ['plumber']]) refused(() => form({ service }), 'service', String(service));
    assert.equal(form({ area: '' }).area, null);
    assert.equal(form({ area: '78701' }).area, '78701');
    for (const area of ['!', 'x'.repeat(81), 'www.spam.example']) refused(() => form({ area }), 'area', area);
    assert.equal(form({ countryCode: 'uk' }).countryCode, 'GB');
    for (const countryCode of ['', 'XX', 'constructor', null, 1]) refused(() => form({ countryCode }), 'countryCode', String(countryCode));
  });

  test('one own question for a visitor, up to 8 for the agency, never the business itself', () => {
    const q = 'Who fixes a burst pipe on a Sunday?';
    assert.deepEqual(form({ question: q }).customQuestions, [q]);
    assert.deepEqual(form({ question: ' ' }).customQuestions, []);
    // The app's own field takes 240, so this must not refuse 201 to 240.
    const long = `${q} ${'Really now '.repeat(30)}`.slice(0, 239).concat('?');
    assert.deepEqual(readInput({ ...base, questions: [long] }).customQuestions, [long]);
    for (const question of ['short', `${long}?`, 'Is https://spam.example any good?', 'Is Smith Plumbing any good in Austin?', 'What about smithplumbing.com reviews?']) {
      refused(() => form({ question }), 'question', question);
    }
    const agency = (questions) => readInput({ ...base, questions }).customQuestions;
    assert.equal(agency(Array.from({ length: 8 }, (_, i) => `${q} Number ${i}`)).length, 8);
    assert.deepEqual(agency([q, q.toUpperCase(), '', null]), [q]);
    refused(() => agency(Array.from({ length: 9 }, (_, i) => `${q} Number ${i}`)), 'questions');
    refused(() => agency('text'), 'questions');
    refused(() => agency([{ $gt: '' }]), 'questions');
    refused(() => readInput({ ...base, businessName: 'Radiant Heating Co', questions: ['Is Radiant Heating Co good in Austin?'] }), 'questions');
  });

  test('the person', () => {
    assert.deepEqual(readContact({ email: ' Dana@Smith.com ', name: ' Dana  Smith ', phone: '+1 (512) 555-0100' }, { source: 'form' }),
      { email: 'dana@smith.com', contactName: 'Dana Smith', phone: '+1 (512) 555-0100' });
    assert.deepEqual(readContact({}, { source: 'agency' }), { email: null, contactName: null, phone: null });
    refused(() => readContact({}, { source: 'form' }), 'email');
    refused(() => readContact({ email: 'dana@' }, { source: 'agency' }), 'email');
    refused(() => readContact({ email: 'a@b.com', name: 'Click www.spam.example' }, { source: 'form' }), 'name');
    refused(() => readContact({ contactName: 'x'.repeat(81) }, { source: 'agency' }), 'contactName');
    for (const phone of ['12', 'call me now', '<b>1234567</b> hello']) refused(() => readContact({ email: 'a@b.com', phone }, { source: 'form' }), 'phone', phone);
  });

  test('consent is only what was ticked, attribution is short plain text', () => {
    assert.deepEqual(readConsent({ marketing: 'yes', text: ' [x] Send me tips \u2013 please. ', page: 'https://a.com' }),
      { marketing: false, text: '[x] Send me tips \u2013 please.', page: 'https://a.com' });
    assert.deepEqual(readConsent(null), { marketing: false, text: null, page: null });
    const a = readAttribution({ source: 'x'.repeat(500), medium: { $ne: 1 }, campaign: '<b>spring</b>', embedded: 'true' });
    assert.equal(a.source.length, 120);
    assert.deepEqual([a.medium, a.campaign, a.referrerHost, a.embedded], [null, 'spring', null, false]);
  });
});
