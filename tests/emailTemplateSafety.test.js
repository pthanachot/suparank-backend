/**
 * BE-EML final round: tenant email template safety.
 *   - R4-1: the logo and support-line strippers run in linear time. A 50 KB
 *     adversarial draft used to block the event loop for about 0.5 to 0.7 s
 *     per preview or send. They give the same result as the old regexes.
 *   - R4-4: the sanitizer never returns the raw string when the tree builder
 *     dropped tokens it should have checked (<body onload>, <frameset>,
 *     <frame>, <head>, a repeated attribute, a <tr> after text), and a
 *     required placeholder inside an HTML comment does not count.
 * No SMTP, no database: the model, brand and flag services are faked.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

require.cache[require.resolve('../src/utils/emailService')] = {
  exports: { sendEmail: async () => ({}), isSingleRecipient: () => true },
};

const portal = require('../src/controllers/emailPortalController');
const brandService = require('../src/services/brandService');
const flagService = require('../src/services/flagService');
const { stripSupportLines, stripLogoImage, stripHtmlComments } = require('../src/utils/emailTemplateStrip');
const { sanitizeEmailHtml } = require('../src/utils/sanitizeEmailHtml');

const ORG = '507f191e810c19729de860ea';

const originals = {
  getBrandForOrg: brandService.getBrandForOrg,
  getPlatformBrand: brandService.getPlatformBrand,
  isFlagLive: flagService.isFlagLive,
};

let brandResult;
beforeEach(() => {
  // A legal custom brand with no support email and no logo: both strippers run.
  brandResult = {
    entitled: true,
    config: { productName: 'Acme' },
    brand: { isCustom: true, productName: 'Acme', supportEmail: '', logoIconUrl: '', logoUrl: '' },
  };
  brandService.getBrandForOrg = async () => brandResult;
  brandService.getPlatformBrand = async () => ({ productName: 'SupaRank', supportEmail: 'support@suparank.ai' });
  flagService.isFlagLive = async () => true;
});
afterEach(() => {
  brandService.getBrandForOrg = originals.getBrandForOrg;
  brandService.getPlatformBrand = originals.getPlatformBrand;
  flagService.isFlagLive = originals.isFlagLive;
});

// The regexes this round replaced, kept here as the reference behaviour.
const oldStripLogoImage = (html) =>
  String(html)
    .replace(/<td\b[^>]*>\s*<img\b[^>]*\{\{logoUrl\}\}[^>]*>\s*<\/td>/gi, '')
    .replace(/<img\b[^>]*\{\{logoUrl\}\}[^>]*>/gi, '');
const oldStripSupportLines = (html) =>
  String(html).replace(/<p\b[^>]*>(?:(?!<\/p>)[\s\S])*?\{\{supportEmail\}\}(?:(?!<\/p>)[\s\S])*?<\/p>/gi, '');

// Small seeded PRNG so a failure is reproducible.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const TOKENS = [
  '<p>', '<p class="x">', '<P>', '</p>', '</P>', '<p', '<pre>', '<param>', '>', '<', ' ', '\n', 'text',
  '{{supportEmail}}', '{{SUPPORTEMAIL}}', '{{logoUrl}}', '<td>', '<td style="a">', '</td>', '<TD>',
  '<img src="{{logoUrl}}">', '<img src="x">', '<img', '<img alt="', '<imgx>', '<tdx>', '"', '</td >',
  '<!--', '-->', '<td><img src="{{logoUrl}}" /></td>', '\t', 'İ', '<p>{{supportEmail}}</p>',
];

const ADVERSARIAL_SUPPORT = '<p>'.repeat(16600) + '<a href="{{acceptUrl}}">';
const ADVERSARIAL_LOGO = `<a href="{{acceptUrl}}">Join</a><!-- ${'<img '.repeat(9900)} -->`;

async function timedPreview(html) {
  const started = process.hrtime.bigint();
  const out = await portal.renderTemplatePreview(
    'member_invite',
    { subject: 'Join {{orgName}}', html },
    ORG,
    { acceptUrl: 'https://app.acme.com/accept-invite?token=t', orgName: 'Acme', inviterName: 'Olive', role: 'client' }
  );
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, out };
}

describe('R4-1: linear-time logo and support-line strippers', () => {
  it('the preview of a 50 KB "<p" draft no longer blocks the event loop', async () => {
    assert.ok(ADVERSARIAL_SUPPORT.length <= 50000);
    // Sanitizing leaves it untouched, so the stripper sees the raw draft.
    const { ms, out } = await timedPreview(ADVERSARIAL_SUPPORT);
    assert.ok(ms < 250, `preview took ${ms.toFixed(1)} ms (was about 520 ms with the old regex)`);
    assert.match(out.html, /accept-invite\?token=t/);
  });

  it('the preview of a 50 KB "<img " draft no longer blocks the event loop', async () => {
    assert.ok(ADVERSARIAL_LOGO.length <= 50000);
    const { ms } = await timedPreview(ADVERSARIAL_LOGO);
    assert.ok(ms < 250, `preview took ${ms.toFixed(1)} ms (was about 740 ms with the old regex)`);
  });

  it('inputs twice the size limit stay fast (the old regexes took seconds)', () => {
    const t = (fn, input) => {
      const s = process.hrtime.bigint();
      fn(input);
      return Number(process.hrtime.bigint() - s) / 1e6;
    };
    // Old regexes on this machine: about 4.9 s, 3.7 s and 3.0 s. New: under 100 ms cold.
    // The 1.5 s bound still separates linear from quadratic on a loaded CI box.
    assert.ok(t(stripSupportLines, '<p '.repeat(33000) + '{{supportEmail}}') < 1500);
    assert.ok(t(stripLogoImage, '{{logoUrl}}' + '<td '.repeat(25000)) < 1500);
    assert.ok(t(stripLogoImage, '<img '.repeat(20000) + '{{logoUrl}}') < 1500);
  });

  it('treats every whitespace character the way \\s did', () => {
    for (let c = 0; c < 0x10000; c++) {
      const ch = String.fromCharCode(c);
      const html = `<td>${ch}<img src="{{logoUrl}}">${ch}</td>`;
      if (stripLogoImage(html) !== oldStripLogoImage(html)) assert.fail(`code point ${c}`);
    }
  });

  it('gives the same result as the old regexes on every default template', () => {
    for (const [id, def] of Object.entries(portal.ORIGINAL_DEFAULT_TEMPLATES)) {
      assert.equal(stripSupportLines(def.html), oldStripSupportLines(def.html), `${id} support`);
      assert.equal(stripLogoImage(def.html), oldStripLogoImage(def.html), `${id} logo`);
    }
  });

  it('gives the same result as the old regexes on hand-made and random markup', () => {
    const cases = [
      '<p>Questions? Write to {{supportEmail}}.</p><p>Bye</p>',
      '<p style="x">a</p><p>b {{supportEmail}} c</p>',
      '<P CLASS="y">{{supportEmail}}</P>',
      '<p title="{{supportEmail}}">no content match</p>',
      '<p>a<p>b {{supportEmail}}</p>',
      '<p class="x</p>">{{supportEmail}}</p>',
      '<pre>{{supportEmail}}</pre>',
      '<table><tr><td align="center">\n  <img src="{{logoUrl}}" alt="">\n</td></tr></table>',
      '<td><img src="{{logoUrl}}"><img src="{{logoUrl}}"></td>',
      '<img alt="x" src="{{LOGOURL}}" /><img src="y">',
      '<td><td><img src="{{logoUrl}}"></td>',
      '',
      'İ<p>İ{{supportEmail}}</p>İ<img src="{{logoUrl}}">',
    ];
    const next = rng(20261211);
    for (let n = 0; n < 4000; n++) {
      const len = 1 + Math.floor(next() * 14);
      let s = '';
      for (let k = 0; k < len; k++) s += TOKENS[Math.floor(next() * TOKENS.length)];
      cases.push(s);
    }
    for (const html of cases) {
      assert.equal(stripSupportLines(html), oldStripSupportLines(html), JSON.stringify(html));
      assert.equal(stripLogoImage(html), oldStripLogoImage(html), JSON.stringify(html));
    }
  });

  it('a no-support, no-logo custom brand still renders a text header and no support line', async () => {
    const html =
      '<table><tr><td><img src="{{logoUrl}}" alt="{{brandName}}"></td></tr></table>' +
      '<p>Questions? {{supportEmail}}</p><p><a href="{{acceptUrl}}">Join</a></p>';
    const { out } = await timedPreview(html);
    assert.doesNotMatch(out.html, /<img/);
    assert.doesNotMatch(out.html, /Questions/);
    assert.doesNotMatch(out.html, /suparank/i);
    assert.match(out.html, /accept-invite/);
  });
});

describe('R4-4: the sanitizer never ships tokens the tree builder dropped', () => {
  const PAYLOADS = [
    ['a frameset with a frame', '<frameset cols="100%"><frame src="https://phish.example/login"></frameset><p><a href="{{acceptUrl}}">x</a></p>', /frame/i],
    ['a trailing <body onload>', '<p>Hi</p><a href="{{acceptUrl}}">Accept</a><body onload="alert(1)">', /onload/i],
    ['a repeated href', '<a href="https://ok.example" href="javascript:alert(1)">x</a>', /javascript/i],
    ['a <tr onclick> after text', '<p>x</p><tr onclick="alert(1)"><td>y</td></tr>', /onclick/i],
    ['a frameset after content in a document', '<!doctype html><html><body><p>x</p><frameset><frame src="https://phish.example"></frameset></body></html>', /frame/i],
    ['a document <body onload> after content', '<!doctype html><html><body><p>x</p><body onload="alert(1)"></body></html>', /onload/i],
  ];
  for (const [label, payload, banned] of PAYLOADS) {
    it(`removes ${label}`, () => {
      const out = sanitizeEmailHtml(payload);
      assert.equal(out.changed, true, label);
      assert.doesNotMatch(out.html, banned);
    });
  }

  it('keeps the safe parts of a cleaned draft', () => {
    const out = sanitizeEmailHtml('<p>Hi</p><a href="{{acceptUrl}}">Accept</a><body onload="alert(1)">');
    assert.match(out.html, /<a href="\{\{acceptUrl\}\}">Accept<\/a>/);
  });

  it('every default template is still returned byte-identical and unchanged', () => {
    for (const [id, def] of Object.entries(portal.ORIGINAL_DEFAULT_TEMPLATES)) {
      const out = sanitizeEmailHtml(def.html);
      assert.equal(out.changed, false, id);
      assert.equal(out.html, def.html, id);
    }
  });

  it('a clean fragment, a <head>-less document and plain comments stay untouched', () => {
    for (const html of [
      '<p>Hi <a href="{{acceptUrl}}" target="_blank">Join</a></p><!-- note -->',
      '<table role="presentation"><tr><td style="padding:8px">x</td></tr></table>',
      '<!--[if mso]><table><tr><td><![endif]--><p>x</p><!--[if mso]></td></tr></table><![endif]-->',
    ]) {
      const out = sanitizeEmailHtml(html);
      assert.equal(out.changed, false, html);
      assert.equal(out.html, html);
    }
  });

  it('a required placeholder only inside a comment is missing', () => {
    assert.deepEqual(
      portal.missingRequiredPlaceholders('member_invite', '<p>Hi</p><!-- {{acceptUrl}} -->', ''),
      ['acceptUrl']
    );
    assert.deepEqual(
      portal.missingRequiredPlaceholders('member_invite', '<!--[if mso]><a href="{{acceptUrl}}">x</a><![endif]-->', ''),
      ['acceptUrl']
    );
    assert.deepEqual(portal.missingRequiredPlaceholders('member_invite', '<p><a href="{{acceptUrl}}">x</a></p>', ''), []);
    // Downlevel-revealed content (<!--[if !mso]><!-->...<!--<![endif]-->) is rendered.
    assert.deepEqual(
      portal.missingRequiredPlaceholders('member_invite', '<!--[if !mso]><!--><a href="{{acceptUrl}}">x</a><!--<![endif]-->', ''),
      []
    );
  });

  it('the frameset draft from the review cannot be saved', () => {
    const draft = '<frameset cols="100%"><frame src="https://phish.example/login"></frameset><!-- {{acceptUrl}} -->';
    const { html } = sanitizeEmailHtml(draft);
    assert.doesNotMatch(html, /frame/i);
    assert.deepEqual(portal.missingRequiredPlaceholders('member_invite', html, ''), ['acceptUrl']);
  });

  it('every default template keeps its required placeholders outside comments', () => {
    for (const [id, def] of Object.entries(portal.ORIGINAL_DEFAULT_TEMPLATES)) {
      assert.deepEqual(portal.missingRequiredPlaceholders(id, def.html, def.subject), [], id);
    }
  });

  it('stripHtmlComments is linear and handles empty and unclosed comments', () => {
    assert.equal(stripHtmlComments('a<!-->b'), 'ab');
    assert.equal(stripHtmlComments('a<!--->b'), 'ab');
    assert.equal(stripHtmlComments('a<!-- x -->b<!-- y'), 'ab');
    const s = process.hrtime.bigint();
    stripHtmlComments('<!--'.repeat(12500));
    assert.ok(Number(process.hrtime.bigint() - s) / 1e6 < 250);
  });
});
