/**
 * The newsletter's own sending domain (phase 3, SPEC-3 section B).
 *
 * WHY THIS FILE EXISTS: the newsletter sends from the same address and domain
 * as password resets, verification codes and receipts. A spam complaint on an
 * issue can therefore push account email into the spam folder, and someone who
 * cannot receive a reset cannot sign in. `NEWSLETTER_URL` and
 * `NEWSLETTER_EMAIL_FROM` move the newsletter off that domain.
 *
 * BOTH VARS ARE UNSET IN PRODUCTION TODAY, so the first describe block is the
 * safety net: with them unset, every emailed URL and the From address must
 * stay BYTE-IDENTICAL to phase 2. The expected values are written out in full
 * rather than built from the code under test, so a change to the path builders
 * fails here instead of in a reader's inbox.
 *
 * No database and no network: links.js and settingsService.js resolve the env
 * on every call, and the one controller case calls the exported `_buildSetup`
 * helper directly with the system settings cache faked.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';
process.env.NEWSLETTER_SECRET = 'test-newsletter-secret';
process.env.APP_URL = 'https://app.test';
delete process.env.FRONTEND_URL;
delete process.env.NEWSLETTER_URL;
delete process.env.NEWSLETTER_EMAIL_FROM;
delete process.env.EMAIL_FROM;

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SRC = path.join(__dirname, '..', '..', 'src');

// The admin controller reads the system settings cache at request time; faked
// so no DB is needed. Installed before the controller is required.
const sysPath = require.resolve(path.join(SRC, 'services/systemSettingsService.js'));
require.cache[sysPath] = {
  id: sysPath,
  filename: sysPath,
  loaded: true,
  exports: {
    getSettings: () => ({ emailNotificationsEnabled: true }),
    loadSettings: async () => ({ emailNotificationsEnabled: true }),
    updateSettings: async () => ({}),
    onSettingsChange: () => {},
    DEFAULTS: {},
  },
};

const links = require(path.join(SRC, 'services/newsletter/links'));
const settingsService = require(path.join(SRC, 'services/newsletter/settingsService'));
const adminController = require(path.join(SRC, 'controllers/newsletterAdminController'));
const { sign, webhookKey } = require(path.join(SRC, 'services/newsletter/tokens'));

const OWN = 'https://newsletter.suparank.ai';
const SEND_ID = '507f191e810c19729de860ea';
const TOKEN = 'tok-abc';

/** Every reader-facing URL builder, called the way the send worker calls it. */
function everyUrl() {
  return {
    confirm: links.confirmUrl(TOKEN),
    unsubscribePage: links.unsubscribePageUrl(TOKEN),
    unsubscribePageWithSend: links.unsubscribePageUrl(TOKEN, SEND_ID),
    oneClick: links.oneClickUnsubscribeUrl(TOKEN, SEND_ID),
    listUnsubscribe: links.listUnsubscribeHeaders(TOKEN, SEND_ID)['List-Unsubscribe'],
    pixel: links.openPixelUrl(SEND_ID),
    click: links.clickUrl(SEND_ID, 'https://suparank.ai/pricing'),
    webVersion: links.webVersionUrl(SEND_ID),
    archive: links.archiveUrl(),
    issue: links.issueUrl('hello-reader'),
    landing: links.landingUrl(),
    webhook: links.brevoWebhookUrl(),
  };
}

function restoreEnv() {
  delete process.env.NEWSLETTER_URL;
  delete process.env.NEWSLETTER_EMAIL_FROM;
  delete process.env.EMAIL_FROM;
  process.env.APP_URL = 'https://app.test';
}

beforeEach(restoreEnv);
afterEach(restoreEnv);

// ─── the safety net: nothing changes while the vars are unset ───────────────

describe('NEWSLETTER_URL unset: every URL is byte-identical to phase 2', () => {
  it('matches the frozen table', () => {
    const sigO = sign('o', SEND_ID);
    const sigV = sign('v', SEND_ID);
    const sigC = sign('c', SEND_ID, 'https://suparank.ai/pricing');
    assert.deepEqual(everyUrl(), {
      confirm: 'https://app.test/newsletter/confirm?t=tok-abc',
      unsubscribePage: 'https://app.test/newsletter/unsubscribe?t=tok-abc',
      unsubscribePageWithSend: `https://app.test/newsletter/unsubscribe?t=tok-abc&s=${SEND_ID}`,
      oneClick: `https://app.test/api/public-newsletter/unsubscribe?t=tok-abc&s=${SEND_ID}`,
      listUnsubscribe: `<https://app.test/api/public-newsletter/unsubscribe?t=tok-abc&s=${SEND_ID}>`,
      pixel: `https://app.test/api/public-newsletter/o/${SEND_ID}/${sigO}.gif`,
      click: `https://app.test/api/public-newsletter/c/${SEND_ID}?u=https%3A%2F%2Fsuparank.ai%2Fpricing&s=${sigC}`,
      webVersion: `https://app.test/newsletter/view/${SEND_ID}?s=${sigV}`,
      archive: 'https://app.test/newsletter/archive',
      issue: 'https://app.test/newsletter/issues/hello-reader',
      landing: 'https://app.test/newsletter',
      webhook: `https://app.test/api/public-newsletter/webhooks/brevo/${webhookKey()}`,
    });
  });

  it('an empty or whitespace-only NEWSLETTER_URL is the same as unset', () => {
    const base = everyUrl();
    for (const v of ['', '   ', '\n']) {
      process.env.NEWSLETTER_URL = v;
      assert.deepEqual(everyUrl(), base, JSON.stringify(v));
    }
  });

  it('follows APP_URL, so a domain cutover still works', () => {
    process.env.APP_URL = 'https://staging.suparank.ai';
    assert.equal(links.confirmUrl(TOKEN), 'https://staging.suparank.ai/newsletter/confirm?t=tok-abc');
    assert.equal(links.landingUrl(), 'https://staging.suparank.ai/newsletter');
    assert.equal(links.newsletterOrigin(), 'https://staging.suparank.ai');
    assert.equal(links.linksOnOwnDomain(), false);
    assert.equal(links.newsletterUrlConfigured(), false);
  });
});

describe('NEWSLETTER_EMAIL_FROM unset: the From address is byte-identical to phase 2', () => {
  it('fromEmail setting wins, then EMAIL_FROM, then the hardcoded platform address', () => {
    assert.equal(settingsService.resolveFromEmail({ fromEmail: 'news@suparank.ai' }), 'news@suparank.ai');
    assert.equal(settingsService.resolveFromEmail({}), 'no-reply@suparank.ai');
    assert.equal(settingsService.resolveFromEmail(null), 'no-reply@suparank.ai');
    process.env.EMAIL_FROM = 'Team <team@suparank.ai>';
    assert.equal(settingsService.resolveFromEmail({}), 'team@suparank.ai');
    assert.equal(settingsService.resolveFromEmail({ fromEmail: 'news@suparank.ai' }), 'news@suparank.ai');
    process.env.EMAIL_FROM = 'bare@suparank.ai';
    assert.equal(settingsService.resolveFromEmail({}), 'bare@suparank.ai');
  });
});

// ─── with the own domain configured ─────────────────────────────────────────

describe('NEWSLETTER_URL set: reader-facing URLs move to the short paths', () => {
  beforeEach(() => {
    process.env.NEWSLETTER_URL = OWN;
  });

  it('matches the frozen table on the newsletter host', () => {
    const sigO = sign('o', SEND_ID);
    const sigV = sign('v', SEND_ID);
    const sigC = sign('c', SEND_ID, 'https://suparank.ai/pricing');
    assert.deepEqual(everyUrl(), {
      confirm: 'https://newsletter.suparank.ai/confirm?t=tok-abc',
      unsubscribePage: 'https://newsletter.suparank.ai/unsubscribe?t=tok-abc',
      unsubscribePageWithSend: `https://newsletter.suparank.ai/unsubscribe?t=tok-abc&s=${SEND_ID}`,
      oneClick: `https://newsletter.suparank.ai/api/public-newsletter/unsubscribe?t=tok-abc&s=${SEND_ID}`,
      listUnsubscribe: `<https://newsletter.suparank.ai/api/public-newsletter/unsubscribe?t=tok-abc&s=${SEND_ID}>`,
      pixel: `https://newsletter.suparank.ai/api/public-newsletter/o/${SEND_ID}/${sigO}.gif`,
      click: `https://newsletter.suparank.ai/api/public-newsletter/c/${SEND_ID}?u=https%3A%2F%2Fsuparank.ai%2Fpricing&s=${sigC}`,
      webVersion: `https://newsletter.suparank.ai/view/${SEND_ID}?s=${sigV}`,
      archive: 'https://newsletter.suparank.ai/archive',
      issue: 'https://newsletter.suparank.ai/issues/hello-reader',
      landing: 'https://newsletter.suparank.ai/',
      // NOT moved: the owner pastes this into Brevo once (see links.js).
      webhook: `https://app.test/api/public-newsletter/webhooks/brevo/${webhookKey()}`,
    });
  });

  it('the Brevo webhook URL does not change when NEWSLETTER_URL is set', () => {
    delete process.env.NEWSLETTER_URL;
    const before = links.brevoWebhookUrl();
    process.env.NEWSLETTER_URL = OWN;
    assert.equal(links.brevoWebhookUrl(), before);
    process.env.NEWSLETTER_URL = 'https://news.example.com/';
    assert.equal(links.brevoWebhookUrl(), before);
    assert.ok(before.startsWith('https://app.test/'));
  });

  it('the signature does not depend on the origin, so old links keep working', () => {
    const own = links.openPixelUrl(SEND_ID);
    delete process.env.NEWSLETTER_URL;
    const app = links.openPixelUrl(SEND_ID);
    assert.notEqual(own, app);
    assert.equal(new URL(own).pathname, new URL(app).pathname);
  });

  it('reports where it stands', () => {
    assert.equal(links.newsletterOrigin(), OWN);
    assert.equal(links.linksOnOwnDomain(), true);
    assert.equal(links.newsletterUrlConfigured(), true);
  });

  it('trims trailing slashes', () => {
    for (const v of [`${OWN}/`, `${OWN}///`, ` ${OWN}/ `]) {
      process.env.NEWSLETTER_URL = v;
      assert.equal(links.newsletterOrigin(), OWN, v);
      assert.equal(links.archiveUrl(), 'https://newsletter.suparank.ai/archive', v);
    }
  });

  it('keeps a port and accepts http for local work', () => {
    process.env.NEWSLETTER_URL = 'http://localhost:3207';
    assert.equal(links.archiveUrl(), 'http://localhost:3207/archive');
    assert.equal(links.landingUrl(), 'http://localhost:3207/');
  });

  it('a path, query or fragment is refused and falls back to APP_URL', () => {
    const warnings = [];
    const realWarn = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
      for (const v of [
        'newsletter.suparank.ai',
        'https://newsletter.suparank.ai/newsletter',
        'https://newsletter.suparank.ai?x=1',
        'https://newsletter.suparank.ai#a',
        'ftp://newsletter.suparank.ai',
        'javascript:alert(1)',
        'https://',
        'https:// news.test',
      ]) {
        process.env.NEWSLETTER_URL = v;
        assert.equal(links.newsletterOrigin(), 'https://app.test', v);
        assert.equal(links.linksOnOwnDomain(), false, v);
        assert.equal(links.newsletterUrlConfigured(), false, v);
        assert.equal(links.confirmUrl(TOKEN), 'https://app.test/newsletter/confirm?t=tok-abc', v);
      }
    } finally {
      console.warn = realWarn;
    }
    // Logged, and logged once: this runs per recipient on a send.
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /NEWSLETTER_URL/);
  });

  it('NEWSLETTER_URL naming the main host keeps the long paths', () => {
    // The short paths only exist where the frontend middleware rewrites them,
    // so pointing the var at the app origin must behave like an unset one.
    process.env.NEWSLETTER_URL = 'https://app.test';
    assert.equal(links.linksOnOwnDomain(), false);
    assert.equal(links.confirmUrl(TOKEN), 'https://app.test/newsletter/confirm?t=tok-abc');
    assert.equal(links.landingUrl(), 'https://app.test/newsletter');
    assert.equal(links.archiveUrl(), 'https://app.test/newsletter/archive');
    // Still "configured", so the setup panel can show that the var is set.
    assert.equal(links.newsletterUrlConfigured(), true);
  });

  it('the host match ignores case but not a different subdomain', () => {
    process.env.NEWSLETTER_URL = 'https://APP.test';
    assert.equal(links.linksOnOwnDomain(), false);
    process.env.NEWSLETTER_URL = 'https://news.app.test';
    assert.equal(links.linksOnOwnDomain(), true);
  });

  it('every URL stays on one host, and no path is doubled', () => {
    for (const [key, raw] of Object.entries(everyUrl())) {
      if (key === 'webhook') continue;
      // listUnsubscribe is the header value, so it arrives in angle brackets.
      const url = new URL(raw.replace(/^<|>$/g, ''));
      assert.equal(url.host, 'newsletter.suparank.ai', key);
      assert.ok(!url.pathname.includes('/newsletter/'), `${key} keeps the short path: ${raw}`);
      assert.ok(!url.pathname.includes('//'), `${key} has no double slash: ${raw}`);
    }
  });
});

describe('NEWSLETTER_EMAIL_FROM', () => {
  it('is used when no fromEmail setting is saved', () => {
    process.env.NEWSLETTER_EMAIL_FROM = 'hello@newsletter.suparank.ai';
    assert.equal(settingsService.resolveFromEmail({}), 'hello@newsletter.suparank.ai');
    assert.equal(settingsService.resolveFromEmail({ fromEmail: '' }), 'hello@newsletter.suparank.ai');
  });

  it('accepts the "Name <address>" form and uses only the address', () => {
    // The setup steps show this form, so a pasted value must work. The display
    // name comes from the fromName setting, not from here.
    process.env.NEWSLETTER_EMAIL_FROM = 'SupaRank <hello@newsletter.suparank.ai>';
    assert.equal(settingsService.resolveFromEmail({}), 'hello@newsletter.suparank.ai');
  });

  it('loses to a saved fromEmail setting', () => {
    process.env.NEWSLETTER_EMAIL_FROM = 'hello@newsletter.suparank.ai';
    assert.equal(settingsService.resolveFromEmail({ fromEmail: 'news@suparank.ai' }), 'news@suparank.ai');
  });

  it('beats EMAIL_FROM', () => {
    process.env.EMAIL_FROM = 'Team <team@suparank.ai>';
    process.env.NEWSLETTER_EMAIL_FROM = 'hello@newsletter.suparank.ai';
    assert.equal(settingsService.resolveFromEmail({}), 'hello@newsletter.suparank.ai');
  });

  it('refuses anything that is not one plain address, and warns once', () => {
    const warnings = [];
    const realWarn = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
      for (const v of [
        'a@b.co,c@d.co',
        'a@b.co;c@d.co',
        'hello@newsletter.suparank.ai\r\nBcc: x@evil.co',
        'no-at-sign',
        'a@b',
        'a b@c.co',
        'a@b@c.co',
        '"a"@b.co',
        '<>',
        'Name <a@b.co> <c@d.co>',
      ]) {
        process.env.NEWSLETTER_EMAIL_FROM = v;
        assert.equal(settingsService.resolveFromEmail({}), 'no-reply@suparank.ai', v);
      }
    } finally {
      console.warn = realWarn;
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /NEWSLETTER_EMAIL_FROM/);
  });
});

describe('resolveSendingDomain', () => {
  it('shared domain today: separate false, nothing configured', () => {
    assert.deepEqual(settingsService.resolveSendingDomain({}), {
      fromEmail: 'no-reply@suparank.ai',
      domain: 'suparank.ai',
      transactionalDomain: 'suparank.ai',
      separate: false,
      configured: false,
      envFromEmailSet: false,
    });
  });

  it('a from address on the same domain is configured but not separate', () => {
    assert.deepEqual(settingsService.resolveSendingDomain({ fromEmail: 'news@suparank.ai' }), {
      fromEmail: 'news@suparank.ai',
      domain: 'suparank.ai',
      transactionalDomain: 'suparank.ai',
      separate: false,
      configured: true,
      envFromEmailSet: false,
    });
  });

  it('a subdomain counts as separate', () => {
    assert.deepEqual(settingsService.resolveSendingDomain({ fromEmail: 'hello@newsletter.suparank.ai' }), {
      fromEmail: 'hello@newsletter.suparank.ai',
      domain: 'newsletter.suparank.ai',
      transactionalDomain: 'suparank.ai',
      separate: true,
      configured: true,
      envFromEmailSet: false,
    });
  });

  it('the env var alone is enough to be separate', () => {
    process.env.NEWSLETTER_EMAIL_FROM = 'SupaRank <hello@newsletter.suparank.ai>';
    assert.deepEqual(settingsService.resolveSendingDomain({}), {
      fromEmail: 'hello@newsletter.suparank.ai',
      domain: 'newsletter.suparank.ai',
      transactionalDomain: 'suparank.ai',
      separate: true,
      configured: true,
      envFromEmailSet: true,
    });
  });

  it('follows EMAIL_FROM for the transactional domain', () => {
    process.env.EMAIL_FROM = 'SupaRank <no-reply@mail.suparank.ai>';
    const s = settingsService.resolveSendingDomain({ fromEmail: 'hello@suparank.ai' });
    assert.equal(s.transactionalDomain, 'mail.suparank.ai');
    assert.equal(s.separate, true);
    const same = settingsService.resolveSendingDomain({ fromEmail: 'hello@mail.suparank.ai' });
    assert.equal(same.separate, false);
  });

  it('compares domains case-insensitively', () => {
    const s = settingsService.resolveSendingDomain({ fromEmail: 'hello@SupaRank.ai' });
    assert.equal(s.domain, 'suparank.ai');
    assert.equal(s.separate, false);
  });

  it('never throws on a nonsense address', () => {
    for (const fromEmail of ['', null, undefined, 'no-at-sign', '@suparank.ai']) {
      const s = settingsService.resolveSendingDomain({ fromEmail });
      assert.equal(typeof s.separate, 'boolean');
    }
  });
});

describe('setup.sendingDomain (what the admin UI reads)', () => {
  const setup = (settings) => adminController._buildSetup({ postalAddress: '', ...settings });

  it('the shared-domain state the owner sees today', () => {
    assert.deepEqual(setup({}).sendingDomain, {
      fromEmail: 'no-reply@suparank.ai',
      domain: 'suparank.ai',
      transactionalDomain: 'suparank.ai',
      separate: false,
      configured: false,
      newsletterUrl: 'https://app.test',
      linksOnOwnDomain: false,
      envSet: { newsletterUrl: false, emailFrom: false },
    });
  });

  it('the separated state, once the owner has finished the setup', () => {
    process.env.NEWSLETTER_URL = OWN;
    process.env.NEWSLETTER_EMAIL_FROM = 'SupaRank <hello@newsletter.suparank.ai>';
    assert.deepEqual(setup({}).sendingDomain, {
      fromEmail: 'hello@newsletter.suparank.ai',
      domain: 'newsletter.suparank.ai',
      transactionalDomain: 'suparank.ai',
      separate: true,
      configured: true,
      newsletterUrl: OWN,
      linksOnOwnDomain: true,
      envSet: { newsletterUrl: true, emailFrom: true },
    });
  });

  it('a half-finished setup is reported as half-finished', () => {
    // Links moved, the From address did not: still the risky state.
    process.env.NEWSLETTER_URL = OWN;
    const half = setup({}).sendingDomain;
    assert.equal(half.linksOnOwnDomain, true);
    assert.equal(half.separate, false);
    // And the other way round.
    delete process.env.NEWSLETTER_URL;
    const other = setup({ fromEmail: 'hello@newsletter.suparank.ai' }).sendingDomain;
    assert.equal(other.separate, true);
    assert.equal(other.linksOnOwnDomain, false);
    assert.equal(other.newsletterUrl, 'https://app.test');
  });

  it('the rest of the setup block is untouched, and the webhook URL stays put', () => {
    process.env.NEWSLETTER_URL = OWN;
    const s = setup({ postalAddress: '1 Main St' });
    assert.equal(s.postalAddress, true);
    assert.equal(s.emailEnabled, true);
    assert.equal(s.fromAddress, 'no-reply@suparank.ai');
    assert.ok(s.webhookUrl.startsWith('https://app.test/api/public-newsletter/webhooks/brevo/'));
  });
});
