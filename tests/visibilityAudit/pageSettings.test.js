'use strict';
/**
 * AI Audits: the agency's page and settings (services/visibilityAudit/
 * pageSettings). Real Mongo, no network.
 *   node --test tests/visibilityAudit/pageSettings.test.js
 */
const a = require('./helpers/agency');
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const VisibilityAuditPage = require('../../src/models/VisibilityAuditPage');
const pageSettings = require('../../src/services/visibilityAudit/pageSettings');

const { db, seedOrg, refused, plain } = a;

let org;
let user;
before(async () => { await db.connect(); await VisibilityAuditPage.init(); }, { timeout: 180000 });
after(async () => { a.restoreBrand(); await db.disconnect(); });
beforeEach(async () => {
  await db.clear();
  await a.seedTiers();
  a.setBrand('platform');
  user = await a.seedUser(`sam${Date.now()}@agency.test`);
  org = plain(await seedOrg({ tier: 'agency', ownerId: user._id, org: { name: 'Müller & Söhne' } }));
});

const save = (body, on = org) => pageSettings.updatePage({ org: on, userId: user._id, body });
const row = () => VisibilityAuditPage.findOne({ organizationId: org._id }).lean();
const PRIVACY = 'https://agency.test/privacy';
const HOOK = 'https://hooks.example.com/in';

describe('the first visit', () => {
  test('makes a page that is not live, with the name as its address and nobody\'s email on it', async () => {
    const page = await pageSettings.ensurePage(org, user._id);
    assert.deepEqual([page.slug, page.live, page.replyToEmail], ['muller-sohne', false, null]);
    const again = await pageSettings.ensurePage(org, null);
    assert.equal(String(again._id), String(page._id));
  });

  test('a taken, reserved, short or unreadable name still gives an address', async () => {
    const slugOf = async (name) => (await pageSettings.ensurePage(plain(await seedOrg({ tier: 'free', org: { name } })), null)).slug;
    assert.equal(await slugOf('North'), 'north');
    assert.equal(await slugOf('North'), 'north-2');
    assert.equal(await slugOf('X'), 'x-team');
    assert.match(await slugOf('\u0e44\u0e17\u0e22'), /^page-[0-9a-f]{6}$/);
    const { RESERVED_SLUGS } = require('../../src/services/visibilityAudit/config');
    assert.ok(!RESERVED_SLUGS.includes(await slugOf(RESERVED_SLUGS.find((s) => s.length > 2))));
    assert.equal(await slugOf('North'), 'north-3');
    assert.match(await slugOf('North'), /^north-[0-9a-f]{6}$/);
  });
});

describe('saving', () => {
  test('writes only what was sent, and every answer has the whole contract', async () => {
    const one = await save({ headline: '  See what AI says  ', services: { access: 'We fix this' }, askPhone: true });
    const two = await save({ buttonText: 'Check now', services: { trust: 'We ask for reviews' }, unknown: 1, organizationId: 'x', funnel: { views: 9 } });
    assert.deepEqual([two.headline, two.buttonText, two.askPhone, two.services], ['See what AI says', 'Check now', true, { access: 'We fix this', listings: null, content: null, trust: 'We ask for reviews' }]);
    assert.deepEqual(Object.keys(one).sort(), Object.keys(two).sort());
    assert.ok(!Object.values(two).includes(undefined));
    const saved = await row();
    assert.deepEqual([saved.funnel.views, String(saved.organizationId), String(saved.updatedBy)], [0, String(org._id), String(user._id)]);
    assert.equal((await save({ headline: '' })).headline, null);
    assert.equal((await save({ postalAddress: '1 Main St\r\n\nAustin, TX\n' })).postalAddress, '1 Main St, Austin, TX');
  });

  test('a bad value names its field and nothing is saved', async () => {
    const cases = [
      [{ slug: 'a' }, 'slug'], [{ slug: 'has space' }, 'slug'], [{ slug: '-x-y' }, 'slug'], [{ slug: 'a--b' }, 'slug'], [{ slug: 'x'.repeat(61) }, 'slug'], [{ slug: { $ne: 1 } }, 'slug'], [{ slug: 'admin' }, 'slug'],
      [{ bookingUrl: 'http://cal.com/x' }, 'bookingUrl'], [{ bookingUrl: 'javascript:alert(1)' }, 'bookingUrl'], [{ bookingUrl: 'https://user:pw@cal.com' }, 'bookingUrl'], [{ privacyUrl: 'https://localhost' }, 'privacyUrl'],
      [{ headline: 'x'.repeat(121) }, 'headline'], [{ headline: ['x'] }, 'headline'], [{ replyToEmail: 'nope' }, 'replyToEmail'], [{ defaultCountryCode: 'XX' }, 'defaultCountryCode'],
      [{ revealMode: 'never' }, 'revealMode'], [{ live: 'yes' }, 'live'], [{ publicDailyCap: 0 }, 'publicDailyCap'], [{ publicDailyCap: 201 }, 'publicDailyCap'], [{ publicDailyCap: 2.5 }, 'publicDailyCap'],
      [{ services: { access: 'x'.repeat(161) } }, 'services.access'], [{ offer: 'x' }, 'offer'], [{ webhook: { url: 'http://hooks.example.com' } }, 'webhook.url'], [{ webhook: { enabled: true } }, 'webhook.url'],
    ];
    for (const [body, field] of cases) {
      const err = await refused(save({ subheadline: 'not saved', ...body }));
      assert.deepEqual([err.status, err.code, err.field], [400, 'VALIDATION', field], JSON.stringify(body));
    }
    assert.equal((await row()).subheadline ?? null, null);
    assert.equal((await refused(save([]))).status, 400);
  });

  test('an address of another page is taken', async () => {
    const other = plain(await seedOrg({ tier: 'agency', org: { name: 'Taken Name' } }));
    await pageSettings.ensurePage(other, null);
    const err = await refused(save({ slug: 'Taken-Name' }));
    assert.deepEqual([err.status, err.code, err.field], [409, 'SLUG_TAKEN', 'slug']);
  });
});

describe('the address for questions', () => {
  test('stays empty until somebody saves it, on every plan; the reader\'s own is only offered', async () => {
    for (const tier of ['free', 'standard', 'agency']) {
      const on = plain(await seedOrg({ tier, ownerId: user._id }));
      const first = await save({}, on);
      assert.deepEqual([first.replyToEmail, first.suggestedReplyTo], [null, user.email], tier);
      assert.equal((await save({ headline: 'x' }, on)).replyToEmail, null, 'saving something else does not take the offer');
      assert.equal((await save({ replyToEmail: 'Hello@Agency.test' }, on)).replyToEmail, 'hello@agency.test');
      assert.equal((await save({ replyToEmail: '' }, on)).replyToEmail, null);
    }
    // Another person reads the settings: their own address is offered, not the first one's.
    const nora = await a.seedUser('nora@agency.test');
    assert.equal((await pageSettings.updatePage({ org, userId: nora._id, body: {} })).suggestedReplyTo, 'nora@agency.test');
  });

  test('a draft that got the login address by itself loses it, a saved one keeps it', async () => {
    const draft = { organizationId: org._id, slug: 'draft', replyToEmail: user.email, createdBy: user._id };
    await VisibilityAuditPage.create(draft);
    assert.equal((await pageSettings.ensurePage(org, user._id)).replyToEmail, null);
    assert.equal((await row()).replyToEmail, null);
    await save({ replyToEmail: user.email });
    assert.equal((await pageSettings.ensurePage(org, user._id)).replyToEmail, user.email);
  });

  test('goes when that person leaves, only from this organization, and a shared address stays', async () => {
    const other = plain(await seedOrg({ tier: 'agency' }));
    await save({ replyToEmail: user.email });
    await save({ replyToEmail: user.email }, other);
    assert.equal(await pageSettings.forgetReplyTo({ orgId: org._id, email: user.email.toUpperCase() }), 1);
    assert.equal((await row()).replyToEmail, null);
    assert.equal((await VisibilityAuditPage.findOne({ organizationId: other._id })).replyToEmail, user.email);
    await save({ replyToEmail: 'hello@agency.test' });
    assert.equal(await pageSettings.forgetReplyTo({ orgId: org._id, email: user.email }), 0);
    assert.equal(await pageSettings.forgetReplyTo({ orgId: org._id, email: '' }), 0);
    assert.equal((await row()).replyToEmail, 'hello@agency.test');
  });
});

describe('the sender of the emails', () => {
  const brandService = require('../../src/services/brandService');
  const withDomain = (emailDomain) => {
    a.setBrand('full');
    const get = brandService.getBrandForOrg;
    brandService.getBrandForOrg = async (...args) => { const r = await get(...args); return { ...r, config: { ...r.config, emailDomain } }; };
  };

  test('full white label: false until its own domain is verified; null on other plans and when it cannot be read', async () => {
    a.setBrand('full');
    assert.equal((await save({})).senderDomainVerified, false);
    withDomain({ domain: 'northwind.test', status: 'pending' });
    assert.equal((await save({})).senderDomainVerified, false);
    withDomain({ domain: 'northwind.test', status: 'verified' });
    assert.equal((await save({})).senderDomainVerified, true);
    const pro = plain(await seedOrg({ tier: 'professional', ownerId: user._id }));
    assert.equal((await save({}, pro)).senderDomainVerified, null);
    a.setBrand('broken');
    assert.equal((await save({})).senderDomainVerified, null);
  });
});

describe('going live', () => {
  test('needs a plan and a privacy link; the organization\'s name counts as legal name', async () => {
    const free = plain(await seedOrg({ tier: 'free', ownerId: user._id }));
    const noPlan = await refused(save({ live: true, privacyUrl: PRIVACY }, free));
    assert.deepEqual([noPlan.status, noPlan.code, noPlan.blockers], [400, 'NOT_READY', ['plan']]);
    const bare = await refused(save({ live: true }));
    assert.deepEqual([bare.code, bare.field, bare.blockers], ['NOT_READY', 'privacyUrl', ['privacy']]);
    assert.deepEqual((await save({})).blockers, ['privacy']);
    const live = await save({ live: true, privacyUrl: PRIVACY });
    assert.deepEqual([live.live, live.blockers], [true, []]);
    const first = (await row()).firstLiveAt;
    await save({ live: false });
    await save({ live: true });
    assert.deepEqual((await row()).firstLiveAt, first);
  });

  test('a live page keeps its privacy link, other fields still save', async () => {
    await save({ live: true, privacyUrl: PRIVACY });
    assert.equal((await refused(save({ privacyUrl: '' }))).field, 'privacyUrl');
    assert.equal((await save({ headline: 'New' })).headline, 'New');
    assert.equal((await save({ privacyUrl: null, live: false })).privacyUrl, null);
  });

  test('the privacy page of a white label brand is enough; the platform\'s never is', async () => {
    a.setBrand('full');
    const s = await save({ live: true });
    assert.deepEqual([s.live, s.privacyUrl, s.brandPrivacyUrl], [true, null, 'https://northwind.test/privacy']);
    assert.ok(s.publicUrl.startsWith('https://app.northwind.test/'));
  });

  test('not while the organization is being closed', async () => {
    assert.equal((await refused(save({ live: true, privacyUrl: PRIVACY }, { ...org, lifecycleStatus: 'winding_down' }))).code, 'ORG_INACTIVE');
  });
});

describe('the webhook', () => {
  test('a new address starts clean, taking it away turns it off', async () => {
    const on = await save({ webhook: { url: HOOK, enabled: true } });
    assert.deepEqual(on.webhook, { url: HOOK, enabled: true, hasSecret: false, pausedReason: null, lastStatus: null, lastAt: null });
    const fail = { 'webhook.failures': 7, 'webhook.pausedReason': 'failing', 'webhook.lastStatus': 500, 'webhook.lastAt': new Date() };
    await VisibilityAuditPage.updateOne({ organizationId: org._id }, { $set: fail });
    assert.equal((await save({ headline: 'x' })).webhook.pausedReason, 'failing');
    const again = await save({ webhook: { enabled: true } });
    assert.deepEqual([again.webhook.pausedReason, again.webhook.lastStatus, (await row()).webhook.failures], [null, 500, 0]);
    assert.equal((await save({ webhook: { url: 'https://hooks.example.com/two' } })).webhook.lastStatus, null);
    assert.deepEqual([(await save({ webhook: { url: '' } })).webhook.enabled, (await row()).webhook.url], [false, null]);
  });

  test('the secret is shown once and stored sealed; a plan without webhooks gets neither', async () => {
    const { secret } = await pageSettings.rotateSecret({ org, userId: user._id });
    assert.ok(secret.length > 20 && !JSON.stringify(await row()).includes(secret));
    const s = await save({});
    assert.ok(s.webhook.hasSecret && !JSON.stringify(s).includes('secretEnc'));
    assert.notEqual((await pageSettings.rotateSecret({ org, userId: user._id })).secret, secret);
    const free = plain(await seedOrg({ tier: 'free', ownerId: user._id }));
    assert.equal((await refused(pageSettings.rotateSecret({ org: free, userId: user._id }))).status, 403);
    const err = await refused(save({ webhook: { url: HOOK } }, free));
    assert.deepEqual([err.status, err.code], [403, 'UPGRADE_REQUIRED']);
  });
});

test('a brand that cannot be read does not close the settings', async () => {
  await save({ headline: 'Hi' });
  a.setBrand('broken');
  const s = await save({});
  assert.deepEqual([s.headline, s.blockers, s.brandPrivacyUrl], ['Hi', [], null]);
});

test('the embed code', () => {
  assert.equal(pageSettings.embedCodeFor({ embedUrl: 'https://app.agency.test/embed/audit/north?a=1&b="2"', slug: 'north' }), `<iframe id="ai-audit-north" src="https://app.agency.test/embed/audit/north?a=1&amp;b=&quot;2&quot;" title="AI visibility audit" loading="lazy" style="display:block;width:100%;max-width:640px;height:720px;margin:0 auto;border:0"></iframe>
<script>
(function () {
  var frame = document.getElementById("ai-audit-north");
  window.addEventListener("message", function (event) {
    if (!frame || event.source !== frame.contentWindow || !event.data || event.data.type !== "audit:height") return;
    var height = Math.ceil(Number(event.data.height));
    if (height > 0) frame.style.height = Math.min(6000, Math.max(200, height)) + "px";
    if (frame.greeted) return;
    frame.greeted = true;
    frame.contentWindow.postMessage({ type: "audit:page", search: location.search, page: location.origin + location.pathname }, "https://app.agency.test");
  });
})();
</script>`);
});

/** The app's own builder, or null when the app is not checked out beside the backend (CI). */
function appBuilder() {
  const app = path.join(__dirname, '../../../suparank');
  const source = path.join(app, 'lib/visibilityAudit/embed.ts');
  const compiler = path.join(app, 'node_modules/typescript');
  if (!fs.existsSync(source) || !fs.existsSync(compiler)) return null;
  const ts = require(compiler);
  const { outputText } = ts.transpileModule(fs.readFileSync(source, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const own = {};
  new Function('exports', outputText)(own);
  return own.buildEmbedCode;
}

// Two repositories print this code. An agency that copied one text and tests
// with the other must not find a difference.
test('the embed code is the text the app builds', (t) => {
  const build = appBuilder();
  if (!build) {
    console.log('# SKIP lib/visibilityAudit/embed.ts of the app was not found beside the backend');
    t.skip('the app is not checked out beside the backend');
    return;
  }
  for (const page of [
    { embedUrl: 'https://app.agency.test/audit/embed/north-star', slug: 'north-star' },
    { embedUrl: 'http://localhost:3801/audit/embed/a1?x=1&y="2"<b>', slug: 'a1' },
    { embedUrl: 'https://reports.agency.test:8443/audit/embed/x', slug: 'x"><script>', title: 'Free "audit" <b> & more' },
  ]) assert.equal(pageSettings.embedCodeFor(page), build(page));
});
