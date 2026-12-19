'use strict';

/**
 * Bug report v3 (19 Dec 2026, production data), lane A "google-answers":
 *  - C1: Google's /goto links carry the destination as a protobuf token
 *    (SerpApi, Aug 2026: "google.com/goto?url=CAES.."). Decoded offline; an
 *    unreadable token falls back to the reference's own domain; a google.com
 *    redirect or a Google search link is never a citation.
 *  - C2: Google's source chips ("AceQuiz +3", "Scrap.io +2") leave the answer
 *    before it is stored and analysed; old results lose the mention only a
 *    chip made (read time + migration).
 *  - H2: names written twice ("PipedrivePipedrive", "X[X](url)") once.
 * Every tester string is used verbatim.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const repair = require('../../src/services/aiTrackerAnswerRepair');
const engine = require('../../src/services/aiTrackerScanEngine');
const { ownCitationTotals } = require('../../src/services/aiTrackerCitations');
const migration = require('../../scripts/migrations/2026-12-tracker-answer-repair');

// ── protobuf goto tokens (the "CAES..." shape SerpApi reported) ────────────
const varint = (n) => {
  const out = [];
  let v = n;
  while (v > 127) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
  out.push(v);
  return out;
};
const lenField = (field, bytes) => Buffer.from([(field << 3) | 2, ...varint(bytes.length), ...bytes]);
const strField = (field, s) => lenField(field, [...Buffer.from(s, 'utf8')]);
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
// field 1 = 1 (varint), field 2 = a nested message { 1: <url>, 3: 7 }.
const nestedToken = (url) => b64url(Buffer.concat([Buffer.from([0x08, 0x01]), lenField(2, [...strField(1, url), 0x18, 0x07])]));
// field 1 = 1, field 2 = the URL itself.
const flatToken = (url) => b64url(Buffer.concat([Buffer.from([0x08, 0x01]), strField(2, url)]));
const gotoProto = (url, host = 'www.google.com') => `https://${host}/goto?url=${nestedToken(url)}`;
// A token Google encrypted: protobuf-shaped ("CAES"), no readable address.
const ENCRYPTED = 'CAESgAFpX3Q0bjVrZWQtYmxvYi1ub3QtYS11cmwtYXQtYWxsLTk4MjM0NzIzNDk4';
const gotoSealed = (n = 0) => `https://google.com/goto?url=${ENCRYPTED}${'ABCD'.slice(0, n % 4 === 1 ? 0 : 0)}${n ? `&sa=${n}` : ''}`;
const plainGoto = (u) => `https://google.com/goto?url=${encodeURIComponent(u)}`;

describe('v3 C1: the /goto protobuf token is decoded offline', () => {
  it('starts like the token SerpApi showed ("CAES...")', () => {
    assert.ok(nestedToken('https://acequiz.ai/').startsWith('CAES'));
    assert.ok(flatToken('https://acequiz.ai/').startsWith('CAES'));
  });

  it('reads a nested and a flat message, base64url without padding', () => {
    assert.equal(repair.decodeGotoToken(nestedToken('https://acequiz.ai/ai-quiz-generator')), 'https://acequiz.ai/ai-quiz-generator');
    assert.equal(repair.decodeGotoToken(flatToken('https://www.pipedrive.com/en/crm?a=1&b=2')), 'https://www.pipedrive.com/en/crm?a=1&b=2');
  });

  it('reads standard base64 with padding, percent-encoded, and "+" turned into a space', () => {
    const url = 'https://scrap.io/blog/best-crm-software-for-sales-teams?ref=a~b>c';
    const std = Buffer.concat([Buffer.from([0x08, 0x01]), strField(2, url)]).toString('base64');
    assert.equal(repair.decodeGotoToken(std), url);
    assert.equal(repair.decodeGotoToken(encodeURIComponent(std)), url);
    assert.equal(repair.decodeGotoToken(std.replace(/\+/g, ' ')), url);
  });

  it('unwraps google.com, www and country hosts, /goto and /url, url= q= and other params', () => {
    const real = 'https://acequiz.ai/';
    assert.equal(repair.unwrapGoogleRedirect(gotoProto(real)), real);
    assert.equal(repair.unwrapGoogleRedirect(gotoProto(real, 'google.com')), real);
    assert.equal(repair.unwrapGoogleRedirect(gotoProto(real, 'www.google.co.th')), real);
    assert.equal(repair.unwrapGoogleRedirect(`https://www.google.com/url?sa=t&q=${nestedToken(real)}`), real);
    assert.equal(repair.unwrapGoogleRedirect(`https://www.google.com/goto?sa=t&source=web&d=${nestedToken(real)}&ved=2ahUKEwi`), real);
    // The plain-address path still works (Dec 19).
    assert.equal(repair.unwrapGoogleRedirect(plainGoto('https://scrap.io/crm?a=1&b=2')), 'https://scrap.io/crm?a=1&b=2');
    assert.equal(repair.unwrapGoogleRedirect('https://www.google.com/url?q=https://www.g2.com/x&sa=U'), 'https://www.g2.com/x');
  });

  it('an unreadable token stays as is and is never a citation of google.com', () => {
    const sealed = gotoSealed();
    assert.equal(repair.decodeGotoToken(ENCRYPTED), null);
    assert.equal(repair.unwrapGoogleRedirect(sealed), sealed);
    assert.equal(repair.isGoogleRedirectLink(sealed), true);
    assert.equal(repair.isGoogleNonCitation(sealed), true);
    assert.equal(engine.urlMatchesDomain(sealed, 'google.com'), false);
    assert.equal(engine.urlMatchesDomain(gotoProto('https://acequiz.ai/x'), 'acequiz.ai'), true);
    // Junk and unsafe values are not decoded.
    assert.equal(repair.decodeGotoToken('javascript:alert(1)'), null);
    assert.equal(repair.decodeGotoToken(b64url(strField(1, 'javascript:alert(1)'))), null);
  });

  it('a Google search link is not a citation', () => {
    const search = 'https://www.google.com/search?q=Pipedrive&stick=H4sIAAAAAAAAAONgVuLSz9U3MDI3SM8yWcQq';
    assert.equal(repair.isGoogleSearchLink(search), true);
    assert.equal(repair.isGoogleNonCitation(search), true);
    assert.equal(engine.urlMatchesDomain(search, 'google.com'), false);
    assert.equal(repair.isGoogleNonCitation('https://developers.google.com/search/docs'), false);
  });

  it('referenceCitationUrl: decoded, else the reference domain (domain-level credit), else nothing', () => {
    assert.equal(repair.referenceCitationUrl({ url: gotoProto('https://acequiz.ai/pricing'), domain: 'acequiz.ai' }), 'https://acequiz.ai/pricing');
    assert.equal(repair.referenceCitationUrl({ url: gotoSealed(), domain: 'www.AceQuiz.ai', source: 'AceQuiz', title: 'AceQuiz Official Website' }), 'https://acequiz.ai/');
    assert.equal(repair.referenceCitationUrl({ url: gotoSealed(), domain: 'google.com', source: 'Scrap.io' }), 'https://scrap.io/');
    assert.equal(repair.referenceCitationUrl({ url: gotoSealed(), domain: 'google.com', source: 'AceQuiz' }), null);
    assert.equal(repair.referenceCitationUrl({ url: 'https://www.google.com/search?q=HubSpot', domain: 'google.com' }), null);
    assert.equal(repair.referenceCitationUrl({ url: 'https://www.semrush.com/blog/ai-overviews/' }), 'https://www.semrush.com/blog/ai-overviews/');
  });
});

/** A DataForSEO organic SERP response with one AI Overview element. */
const serp = (markdown, references, links = []) => ({
  status_code: 20000,
  tasks: [{
    status_code: 20000,
    result: [{
      items: [{
        type: 'ai_overview',
        items: [{ type: 'ai_overview_element', markdown, references, links }],
      }],
    }],
  }],
});

/** What searchGoogleSurface stores, from a response (same steps, no network). */
function parseLikeScan(data) {
  const parsed = engine.__test.parseGoogleAiResult(data);
  const cleaned = repair.cleanGoogleText(parsed.answer, { sourceNames: parsed.sourceNames });
  const answer = repair.cleanGoogleText(
    engine.__test.normalizeGoogleAnswer(cleaned, parsed.citations, { linkTargets: parsed.linkTargets, sourceTitles: parsed.sourceTitles }),
    { sourceNames: parsed.sourceNames },
  );
  return { parsed, answer };
}

describe('v3 C1 + C2: "What is AceQuiz?" reads as AI Overviews: Cited acequiz.ai', () => {
  const sealedAce = 'https://google.com/goto?url=CAESgAFzZWFsZWQtYWNlcXVpei1vZmZpY2lhbC13ZWJzaXRl';
  const sealedPlay = 'https://google.com/goto?url=CAESgAFzZWFsZWQtZ29vZ2xlLXBsYXktbGlzdGluZw';
  const md = `AceQuiz (\`acequiz.ai\`[[1]](${sealedAce})) is an AI-powered study and exam-prep platform that turns notes into quizzes.`
    + `AceQuiz Official Website[AceQuiz Official Website](${sealedAce}) It is also on Google Play[Google Play](https://www.google.com/search?q=Google+Play).`
    + `Google Play +1[[2]](${sealedPlay})`;
  const refs = [
    { type: 'ai_overview_reference', source: 'AceQuiz', domain: 'acequiz.ai', url: sealedAce, title: 'AceQuiz Official Website', text: 'AceQuiz turns notes into quizzes.' },
    { type: 'ai_overview_reference', source: 'Google Play', domain: 'play.google.com', url: sealedPlay, title: 'AceQuiz - Apps on Google Play', text: '...' },
  ];

  it('credits acequiz.ai, keeps the title and site name, stores no google.com source', () => {
    const { parsed, answer } = parseLikeScan(serp(md, refs, [{ type: 'link_element', url: 'https://www.google.com/search?q=AceQuiz', title: 'AceQuiz' }]));
    assert.deepEqual(parsed.citations, ['https://acequiz.ai/', 'https://play.google.com/']);
    assert.ok(parsed.sources.some((s) => s.url === 'https://acequiz.ai/' && s.title === 'AceQuiz Official Website' && s.sourceName === 'AceQuiz'));
    assert.ok(!parsed.sources.some((s) => /(^|\.)google\.com$/.test(s.domain) && !/^play\./.test(s.domain)));
    assert.ok(!/google\.com\/(goto|search)/.test(answer), answer);
    assert.match(answer, /^AceQuiz \(`acequiz\.ai`\[acequiz\.ai\]\(https:\/\/acequiz\.ai\/\)\) is an AI-powered study/);
    const totals = ownCitationTotals([{ platformId: 'ai_overview', citedUrls: engine.answerCitationUrls(answer, parsed.citations) }], 'acequiz.ai');
    assert.equal(totals.answersCitingYou, 1);
  });

  it('the chip and the doubled title, store and search names are gone from the text', () => {
    const { answer } = parseLikeScan(serp(md, refs));
    assert.ok(!/AceQuiz Official WebsiteAceQuiz Official Website/.test(answer), answer);
    assert.ok(!/Google PlayGoogle Play/.test(answer), answer);
    assert.ok(!/Google Play \+1/.test(answer), answer);
    assert.ok(!/\[AceQuiz Official Website\]/.test(answer), answer);
    assert.match(answer, /It is also on Google Play\./);
  });
});

describe('v3 C2: Google source chips leave the answer (tester strings verbatim)', () => {
  const thai = 'Quizgecko สร้างแบบทดสอบจากไฟล์ PDF และสไลด์ได้อัตโนมัติ พร้อมระบบติดตามพัฒนาการAceQuiz +3[2] [3] [4] [5]';

  it('the Thai prompt: "...ติดตามพัฒนาการAceQuiz +3[2] [3] [4] [5]"', () => {
    assert.equal(repair.stripSourceChips(thai), 'Quizgecko สร้างแบบทดสอบจากไฟล์ PDF และสไลด์ได้อัตโนมัติ พร้อมระบบติดตามพัฒนาการ[2] [3] [4] [5]');
    // As stored: markers are links.
    const stored = `พร้อมระบบติดตามพัฒนาการAceQuiz +3[google.com](${gotoSealed(2)}) [google.com](${gotoSealed(3)})`;
    const out = repair.repairAnswerText(stored, { platformId: 'ai_overview' });
    assert.ok(!/AceQuiz/.test(out), out);
    assert.ok(!/google\.com/.test(out), out);
    assert.match(out, /^พร้อมระบบติดตามพัฒนาการ/);
  });

  it('"operations.Scrap.io +2" is removed whole (Dec 19 cut it to "operations.Scrap.")', () => {
    assert.equal(repair.stripSourceChips('It suits enterprise operations.Scrap.io +2[1]'), 'It suits enterprise operations. [1]');
    assert.equal(repair.stripSourceChips('It suits enterprise operations.Scrap.io +2 [1]'), 'It suits enterprise operations. [1]');
    // Glued after a bold sentence: the shape that cut it in the middle.
    assert.equal(repair.stripSourceChips('**It suits enterprise operations.**Scrap.io +2[[1]](https://scrap.io/a)'), '**It suits enterprise operations.**[[1]](https://scrap.io/a)');
    assert.ok(!/operations\.Scrap\./.test(repair.stripSourceChips('**It suits enterprise operations.**Scrap.io +2[[1]](https://scrap.io/a)')));
  });

  it('"Salesforce +2[4]", "Techila Global Services +2[1]", "Pipedrive +2", "ThetaWise +1"', () => {
    assert.equal(repair.stripSourceChips('Best for large enterprises.Salesforce +2[4]'), 'Best for large enterprises. [4]');
    assert.equal(repair.stripSourceChips('Custom builds cost more.Techila Global Services +2[1]'), 'Custom builds cost more. [1]');
    assert.equal(repair.stripSourceChips('Its pipeline view is the simplest.Pipedrive +2'), 'Its pipeline view is the simplest.');
    assert.equal(repair.stripSourceChips('It explains each step.ThetaWise +1\nNext paragraph.'), 'It explains each step.\nNext paragraph.');
    // Glued to a lower-case word (no punctuation) and to a bold end.
    assert.equal(repair.stripSourceChips('built for small sales teamsPipedrive +2[1]'), 'built for small sales teams[1]');
    assert.equal(repair.stripSourceChips('**Visual pipeline**Pipedrive +2'), '**Visual pipeline**');
  });

  it('"Reddit·r/Productivity", "YouTube·OneHourProfessor +3", "G2 +3", "PCMag +2"', () => {
    assert.equal(repair.stripSourceChips('Students like spaced repetition.Reddit·r/Productivity[3]'), 'Students like spaced repetition. [3]');
    assert.equal(repair.stripSourceChips('Students like spaced repetition.Reddit · r/Productivity'), 'Students like spaced repetition.');
    assert.equal(repair.stripSourceChips('It adds to the bill.YouTube·OneHourProfessor +3\nMore.'), 'It adds to the bill.\nMore.');
    assert.equal(repair.stripSourceChips('Expect a longer rollout.G2 +3'), 'Expect a longer rollout.');
    assert.equal(repair.stripSourceChips('Good for outbound calling and email.PCMag +2[](https://pcmag.com/a)'), 'Good for outbound calling and email. [](https://pcmag.com/a)');
  });

  it('with the response names: a chip without a count, and a spaced chip with one', () => {
    assert.equal(repair.stripSourceChips('It turns notes into quizzes.AceQuiz Official Website[1]', ['AceQuiz Official Website']), 'It turns notes into quizzes. [1]');
    assert.equal(repair.stripSourceChips('Its pipeline view is the simplest. Pipedrive +2 [1]', ['Pipedrive']), 'Its pipeline view is the simplest. [1]');
  });

  it('real text stays: names in prose, prices, camel-case names, host names', () => {
    const keep = [
      'Pipedrive +2 more seats are free.',
      'The best is HubSpot +2 others.',
      'We like AceQuiz +3 times a week.',
      'Buy the iPhone +2 cases.',
      'Pricing starts at $14.99 +tax. Version 2.0 is out.',
      'See scrap.io for more.',
      'AceQuiz (acequiz.ai[1]) is an AI-powered study and exam-prep platform.',
      'Use Pipedrive.It is simple.',
      'แนะนำให้ใช้AceQuiz[2] เพราะใช้ง่าย',
      '**Best for small teams:**Pipedrive[1]',
      '[HubSpot](https://hubspot.com)Sales Hub[1]',
    ];
    for (const s of keep) assert.equal(repair.stripSourceChips(s), s, s);
    assert.equal(repair.stripSourceChips('**Best for small teams:**Pipedrive[1]', ['Pipedrive']), '**Best for small teams:**Pipedrive[1]');
    assert.equal(repair.stripSourceChips('**It suits enterprise operations.**Scrap.io[1]', ['Scrap.io']), '**It suits enterprise operations.**[1]');
    assert.equal(repair.stripSourceChips('AceQuiz (acequiz.ai[1]) is an AI-powered study platform.', ['acequiz.ai', 'AceQuiz']), 'AceQuiz (acequiz.ai[1]) is an AI-powered study platform.');
    assert.equal(repair.stripSourceChips('Visit www.g2.com today.', ['g2.com']), 'Visit www.g2.com today.');
  });

  it('astral characters (emoji, math capitals) never stall the chip scan', () => {
    const s = 'Top pick 🚀 𝐀𝐜𝐞𝐐𝐮𝐢𝐳 is fast. 𝐁est app +2 cards.\n'.repeat(50);
    assert.equal(repair.stripSourceChips(s, ['𝐀𝐜𝐞𝐐𝐮𝐢𝐳']), s);
    assert.equal(repair.stripSourceChips('Great for teams 🚀.Pipedrive +2[1]'), 'Great for teams 🚀. [1]');
  });

  it('idempotent', () => {
    const once = repair.repairAnswerText(thai, { platformId: 'ai_overview' });
    assert.equal(repair.repairAnswerText(once, { platformId: 'ai_overview' }), once);
  });
});

describe('v3 C2: an old result whose only mention was a chip reads as not mentioned', () => {
  const thaiAnswer = `Quizgecko สร้างแบบทดสอบจากไฟล์ PDF ได้อัตโนมัติ พร้อมระบบติดตามพัฒนาการAceQuiz +3[google.com](${gotoSealed(1)}) [google.com](${gotoSealed(2)})\n\nKnowt และ Quizlet ก็เป็นตัวเลือกที่ดี`;
  const thaiResult = () => ({
    platformId: 'ai_overview',
    source: 'app',
    mentioned: true,
    position: 6,
    rank: 6,
    rankTotal: 6,
    rankMethod: 'text-order',
    brandRanking: [
      { brandName: 'Quizgecko', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'Knowt', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'Quizlet', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 1 },
    ],
    cited: false,
    citationCount: 2,
    citedUrls: [gotoSealed(1), gotoSealed(2)],
    sources: [{ url: gotoSealed(1), domain: 'google.com' }, { url: gotoSealed(2), domain: 'google.com' }],
    aiResponse: thaiAnswer,
  });

  it('read time (repairScansInPlace with the own brand): not mentioned, no rank, no google.com citations', () => {
    const pl = thaiResult();
    repair.repairScansInPlace([{ results: [{ platforms: [pl] }] }], { ownBrand: 'acequiz' });
    assert.equal(pl.mentioned, false);
    assert.equal(pl.rank, null);
    assert.equal(pl.rankTotal, null);
    assert.equal(pl.position, null);
    assert.ok(!pl.brandRanking.some((b) => b.isTargetBrand));
    assert.equal(pl.brandRanking.length, 3);
    assert.deepEqual(pl.citedUrls, []);
    assert.equal(pl.citationCount, 0);
    assert.deepEqual(pl.sources, []);
    assert.ok(!/AceQuiz|google\.com/.test(pl.aiResponse), pl.aiResponse);
  });

  it('a real mention stays (the count drops by the chip only)', () => {
    const pl = thaiResult();
    pl.aiResponse = `AceQuiz เป็นแอปที่ดี\n\n${thaiAnswer}`;
    pl.brandRanking = [{ brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 2 }, ...pl.brandRanking.filter((b) => !b.isTargetBrand)];
    pl.rank = 1;
    repair.repairPlatformResult(pl, { ownBrand: 'acequiz' });
    assert.equal(pl.mentioned, true);
    assert.equal(pl.rank, 1);
    assert.equal(pl.brandRanking.find((b) => b.isTargetBrand).mentionCount, 1);
  });

  it('other engines and results without the own brand are left alone', () => {
    const pl = { ...thaiResult(), platformId: 'perplexity' };
    repair.repairPlatformResult(pl, { ownBrand: 'acequiz' });
    assert.equal(pl.mentioned, true);
    const noBrand = thaiResult();
    repair.repairPlatformResult(noBrand, {});
    assert.equal(noBrand.mentioned, true);
  });

  it('migration: recomputes mention, rank, cited; a second run changes nothing', () => {
    const { copy, changed } = migration.repairResult(thaiResult(), { domain: 'acequiz.ai', ownBrand: 'acequiz' });
    for (const f of ['aiResponse', 'citedUrls', 'citationCount', 'sources', 'brandRanking', 'mentioned', 'position', 'rank', 'rankTotal']) {
      assert.ok(changed.includes(f), `${f} changed`);
    }
    assert.equal(copy.mentioned, false);
    assert.equal(copy.rank, null);
    const again = migration.repairResult(copy, { domain: 'acequiz.ai', ownBrand: 'acequiz' });
    assert.deepEqual(again.changed, []);
  });

  it('migration: a decodable token credits the monitor (cited true)', () => {
    const pl = {
      platformId: 'ai_overview', mentioned: true, cited: false, citationCount: 1,
      citedUrls: [gotoProto('https://acequiz.ai/ai-quiz-generator')],
      aiResponse: `AceQuiz (acequiz.ai[google.com](${gotoProto('https://acequiz.ai/ai-quiz-generator')})) is an AI-powered study and exam-prep platform.`,
    };
    const { copy, changed } = migration.repairResult(pl, { domain: 'acequiz.ai', ownBrand: 'acequiz' });
    assert.ok(changed.includes('cited'));
    assert.equal(copy.cited, true);
    assert.deepEqual(copy.citedUrls, ['https://acequiz.ai/ai-quiz-generator']);
    assert.match(copy.aiResponse, /\[acequiz\.ai\]\(https:\/\/acequiz\.ai\/ai-quiz-generator\)/);
  });

  it('stored sources with a real domain fall back to it; google search sources go', () => {
    const out = repair.repairSources([
      { url: gotoSealed(1), domain: 'acequiz.ai', title: 'AceQuiz Official Website', sourceName: 'AceQuiz' },
      { url: 'https://www.google.com/search?q=Desmos', domain: 'google.com' },
      { url: gotoSealed(2), domain: 'google.com' },
      { url: 'https://www.knowt.com/', domain: 'knowt.com' },
    ]);
    assert.deepEqual(out.map((s) => s.url), ['https://acequiz.ai/', 'https://www.knowt.com/']);
    assert.equal(out[0].title, 'AceQuiz Official Website');
  });
});

describe('v3 C1 + C2 on the live DataForSEO capture, as Google now links it (/goto + chips)', () => {
  const live = require('./fixtures/dataforseo-ai-mode-live.json');
  // Every address becomes an unreadable /goto token (one per page), and a
  // chip named after the first reference's site is glued after a sentence.
  function asGoogleNow() {
    const data = JSON.parse(JSON.stringify(live));
    const tokens = new Map();
    const sealed = (u) => {
      if (!tokens.has(u)) tokens.set(u, `https://www.google.com/goto?url=CAES${b64url(Buffer.from(`sealed-page-${tokens.size}-no-address-inside`))}`);
      return tokens.get(u);
    };
    const it = data.tasks[0].result[0].items[0];
    const swap = (md) => md.replace(/\]\((https?:\/\/[^)\s]+)\)/g, (m, u) => `](${sealed(u)})`);
    it.markdown = swap(it.markdown).replace('cycling between designated periods of eating and fasting.', 'cycling between designated periods of eating and fasting.Johns Hopkins Medicine +2')
      .replace('stored in your liver and muscles as glycogen.', 'stored in your liver and muscles as glycogen.Mass General Brigham +1');
    assert.ok(it.markdown.includes('fasting.Johns Hopkins Medicine +2[]('), 'chip 1 injected');
    assert.ok(it.markdown.includes('glycogen.Mass General Brigham +1[]('), 'chip 2 injected');
    for (const r of it.references || []) r.url = sealed(r.url);
    for (const child of it.items || []) {
      if (typeof child.markdown === 'string') child.markdown = swap(child.markdown);
      for (const r of child.references || []) r.url = sealed(r.url);
    }
    return { data, hosts: (it.references || []).map((r) => repair.referenceHost(r.domain)) };
  }

  it('every citation is a real site (domain-level), none is google.com, the chips are gone', () => {
    const { data, hosts } = asGoogleNow();
    const { parsed, answer } = parseLikeScan(data);
    assert.ok(parsed.citations.length >= 3);
    for (const c of parsed.citations) assert.ok(!/google\.com/.test(new URL(c).hostname), c);
    for (const h of hosts.slice(0, 3)) assert.ok(parsed.citations.includes(`https://${h}/`), h);
    assert.ok(!/google\.com\/goto/.test(answer));
    assert.ok(!/Johns Hopkins Medicine|Mass General Brigham/.test(answer), answer.slice(0, 400));
    assert.match(answer, /cycling between designated periods of eating and fasting\. \[/);
    assert.match(answer, /stored in your liver and muscles as glycogen\. \[/);
    assert.ok(parsed.sources.every((s) => s.domain && !/google\.com$/.test(s.domain)));
    assert.equal(engine.urlMatchesDomain(parsed.citations[0], hosts[0]), true);
  });
});

describe('v3 C1: AI Mode in-text Google search links are not sources', () => {
  it('unlinked (label kept), left out of citations', () => {
    const md = 'Top picks: [NotebookLM](https://www.google.com/search?q=NotebookLM&sca_esv=1) and [Khanmigo](https://www.khanmigo.ai/) for STEM.[[1]](https://www.google.com/search?q=study+apps)';
    const { parsed, answer } = parseLikeScan(serp(md, [{ source: 'Khanmigo', domain: 'www.khanmigo.ai', url: 'https://www.khanmigo.ai/', title: 'Khanmigo' }], [
      { type: 'link_element', url: 'https://www.google.com/search?q=NotebookLM&sca_esv=1', title: 'NotebookLM' },
    ]));
    assert.deepEqual(parsed.citations, ['https://www.khanmigo.ai/']);
    assert.ok(!/google\.com/.test(answer), answer);
    assert.match(answer, /Top picks: NotebookLM and \[Khanmigo\]\(https:\/\/www\.khanmigo\.ai\/\) for STEM\./);
    const stored = repair.repairCitedUrls(['https://www.google.com/search?q=NotebookLM', 'https://www.khanmigo.ai/', gotoSealed()]);
    assert.deepEqual(stored, ['https://www.khanmigo.ai/']);
  });
});

describe('v3 H2: names written twice are written once (tester strings verbatim)', () => {
  const doubled = [
    ['PipedrivePipedrive', 'Pipedrive'],
    ['HubSpotHubSpot', 'HubSpot'],
    ['HubSpot Sales PricingHubSpot Sales Pricing', 'HubSpot Sales Pricing'],
    ['Zoho CRMZoho CRM', 'Zoho CRM'],
    ['HubSpot CRMHubSpot CRM', 'HubSpot CRM'],
    ['AceQuizAceQuiz', 'AceQuiz'],
    ['Google PlayGoogle Play', 'Google Play'],
    ['AceQuiz Official WebsiteAceQuiz Official Website', 'AceQuiz Official Website'],
    ['NotebookLMNotebookLM', 'NotebookLM'],
    ['Wolfram Alpha ProWolfram Alpha Pro', 'Wolfram Alpha Pro'],
    ['KhanmigoKhanmigo', 'Khanmigo'],
    ['DesmosDesmos', 'Desmos'],
  ];

  it('plain, in a sentence, before Thai text', () => {
    for (const [x, one] of doubled) {
      assert.equal(repair.collapseRepeatedNames(x), one, x);
      assert.equal(repair.collapseRepeatedNames(`- ${x}: best for teams.`), `- ${one}: best for teams.`, x);
      assert.equal(repair.cleanGoogleText(`ใช้${x}เพื่อ`), `ใช้${one}เพื่อ`, x);
    }
  });

  it('every stored form: X[X](url), [X](url)X, X [X](url), **X**X, X**X**, search links', () => {
    for (const [, x] of doubled) {
      const url = 'https://example.com/p';
      assert.equal(repair.collapseRepeatedNames(`${x}[${x}](${url}) is good.`), `[${x}](${url}) is good.`, x);
      assert.equal(repair.collapseRepeatedNames(`[${x}](${url})${x} is good.`), `[${x}](${url}) is good.`, x);
      assert.equal(repair.collapseRepeatedNames(`Try ${x} [${x}](${url}) now.`), `Try [${x}](${url}) now.`, x);
      assert.equal(repair.collapseRepeatedNames(`**${x}**${x} is good.`), `**${x}** is good.`, x);
      assert.equal(repair.collapseRepeatedNames(`${x}**${x}** is good.`), `${x} is good.`, x);
      // A Google search link copy: only the plain name is kept.
      assert.equal(repair.cleanGoogleText(`${x}[${x}](https://www.google.com/search?q=x) is good.`), `${x} is good.`, x);
    }
  });

  it('real words survive', () => {
    const keep = ['TomTom maps', 'Bora Bora', 'BonBon', 'the the', 'Hello hello', 'ABAB', '20252025', 'Mississippi', 'Salesforce Sales Cloud', 'HubSpot and HubSpot CRM'];
    for (const s of keep) assert.equal(repair.collapseRepeatedNames(s), s, s);
    // Dec 19 forms still collapse.
    assert.equal(repair.cleanGoogleText('Zoho CRM**Zoho** CRM is cheap.'), 'Zoho CRM is cheap.');
  });

  it('own-brand mentions are no longer inflated by doubled links, chips or source titles', () => {
    const { rankByAnswerText } = engine.__test;
    const raw = 'AceQuiz[AceQuiz](https://acequiz.ai/) is a study app.AceQuiz +3[[1]](https://acequiz.ai/a)';
    const count = (t) => (rankByAnswerText([], t, 'acequiz').find((b) => b.isTargetBrand) || { mentionCount: 0 }).mentionCount;
    assert.equal(count(raw), 3);
    assert.equal(count(repair.cleanGoogleText(raw, { sourceNames: ['AceQuiz'] })), 1);
  });
});

// ── v3 independent review (lane A): confirmed problems, one test each ──────
describe('v3 review: lane A fixes', () => {
  const brandProfile = require('../../src/services/aiTrackerBrandProfile');

  it('C2: a counted name after a sentence end is prose when a lower-case word follows', () => {
    const prose = 'Pipedrive costs $14. Pipedrive +2 seats are extra.';
    assert.equal(repair.stripSourceChips(prose, ['Pipedrive']), prose);
    // The chip forms still go: before a marker, at the line end, before a new sentence.
    assert.equal(repair.stripSourceChips('for teams. Pipedrive +2[4]', ['Pipedrive']), 'for teams. [4]');
    assert.equal(repair.stripSourceChips('for teams. Pipedrive +2', ['Pipedrive']), 'for teams.');
    for (const keep of ['Pipedrive +2 seats', 'Office 365 +1', 'Windows 11 +', 'C++', 'Notion AI +', 'Grade 9 +2 classes', '$29 +tax', 'Salesforce (+2 add-ons)']) {
      assert.equal(repair.cleanGoogleText(`We use ${keep} here.`, { sourceNames: ['Pipedrive', 'Salesforce', 'Office'] }), `We use ${keep} here.`);
    }
  });

  it('C2: a chip written as a link label is a source marker, not a mention', () => {
    const out = repair.cleanGoogleText('ติดตามพัฒนาการ[AceQuiz +3](https://acequiz.ai/)[[2]](https://example.com/a)', { sourceNames: ['AceQuiz'] });
    assert.ok(!/AceQuiz/.test(out), out);
    assert.match(out, /\[acequiz\.ai\]\(https:\/\/acequiz\.ai\/\)/);
    const dotted = repair.cleanGoogleText('study tips.[Reddit·r/Productivity](https://www.reddit.com/r/productivity/)');
    assert.equal(dotted, 'study tips.[reddit.com](https://www.reddit.com/r/productivity/)');
    // A decodable /goto chip link in a parsed answer: the site is cited, the brand is not named.
    const { parsed, answer } = parseLikeScan(serp(
      `Quizgecko สร้างแบบทดสอบจาก PDF ได้ ติดตามพัฒนาการ[AceQuiz +3](${gotoProto('https://acequiz.ai/blog')})[[2]](${gotoProto('https://quizgecko.com/')})`,
      [{ type: 'ai_overview_reference', source: 'AceQuiz', domain: 'acequiz.ai', url: gotoProto('https://acequiz.ai/blog'), title: 'AceQuiz blog' }],
    ));
    assert.ok(parsed.citations.includes('https://acequiz.ai/blog'));
    const own = engine.__test.rankByAnswerText([], answer, 'acequiz').find((b) => b.isTargetBrand);
    assert.ok(!own || own.mentionCount === 0, answer);
  });

  it('H2: both copies bold and glued are written once; real doubled words stay', () => {
    for (const x of ['Pipedrive', 'HubSpot Sales Pricing', 'Zoho CRM', 'HubSpot CRM', 'AceQuiz', 'Google Play', 'AceQuiz Official Website', 'NotebookLM', 'Wolfram Alpha Pro', 'Khanmigo', 'Desmos']) {
      assert.equal(repair.cleanGoogleText(`Try **${x}****${x}** today.`), `Try **${x}** today.`);
    }
    for (const keep of ['TomTom', 'Mahi Mahi', 'Bora Bora', 'Baden-Baden', 'Walla Walla', 'Sirhan Sirhan', 'New York, New York', 'Talk Talk']) {
      assert.equal(repair.cleanGoogleText(`We saw **${keep}** and ${keep}.`), `We saw **${keep}** and ${keep}.`);
    }
  });

  it('C1: a token that decodes to a private host falls back to the reference domain', () => {
    const ref = { url: gotoProto('http://127.0.0.1/admin'), domain: 'www.acequiz.ai', source: 'AceQuiz' };
    assert.equal(repair.referenceCitationUrl(ref), 'https://acequiz.ai/');
    assert.equal(repair.referenceCitationUrl({ url: gotoSealed(), domain: 'metadata.google.internal' }), 'https://metadata.google.internal/');
    assert.equal(engine.isSafeCitationURL('https://metadata.google.internal/'), false);
  });

  it('C1: read time credits an old result whose redirects now read as your pages (monitor in scope, credit only)', () => {
    const stored = () => ({
      platformId: 'ai_overview', mentioned: true, cited: false, citationCount: 2,
      citedUrls: [gotoProto('https://acequiz.ai/'), gotoProto('https://www.quizlet.com/')],
      sources: [{ url: gotoProto('https://acequiz.ai/'), domain: 'google.com' }],
      aiResponse: 'AceQuiz (acequiz.ai) is an AI study platform.',
    });
    const inScope = stored();
    brandProfile.runWithTracker({ domain: 'acequiz.ai' }, () => repair.repairScansInPlace([{ results: [{ platforms: [inScope] }] }], { ownBrand: 'acequiz' }));
    assert.equal(inScope.cited, true);
    assert.deepEqual(inScope.citedUrls, ['https://acequiz.ai/', 'https://www.quizlet.com/']);
    assert.equal(inScope.citationCount, 2);
    // No monitor in scope: the citations still read right, the flag is left as stored.
    const noScope = stored();
    repair.repairScansInPlace([{ results: [{ platforms: [noScope] }] }], { ownBrand: 'acequiz' });
    assert.equal(noScope.cited, false);
    // Credit only: a stored "cited" is never turned off at read time.
    const kept = { ...stored(), cited: true, citedUrls: [gotoProto('https://www.quizlet.com/')] };
    brandProfile.runWithTracker({ domain: 'acequiz.ai' }, () => repair.repairScansInPlace([{ results: [{ platforms: [kept] }] }], { ownBrand: 'acequiz' }));
    assert.equal(kept.cited, true);
  });

  it('C2: a result repaired first without the brand is still corrected once the brand is known', () => {
    const pl = {
      platformId: 'ai_overview', mentioned: true, position: 2, rank: 2, rankTotal: 2,
      brandRanking: [{ brandName: 'Quizgecko', isTargetBrand: false, mentionCount: 1 }, { brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 1 }],
      aiResponse: 'Quizgecko builds quizzes from PDFs.AceQuiz +3[[2]](https://quizgecko.com/)',
      citedUrls: ['https://quizgecko.com/'], sources: [],
    };
    repair.repairPlatformResult(pl, {});
    assert.equal(pl.mentioned, true);
    repair.repairPlatformResult(pl, { ownBrand: 'acequiz' });
    assert.equal(pl.mentioned, false);
    assert.equal(pl.rank, null);
    // Once only, and only ever lower.
    assert.equal(repair.repairPlatformResult(pl, { ownBrand: 'acequiz' }), false);
  });

  it('C1: hostile tokens never throw or hang', () => {
    const t0 = Date.now();
    assert.equal(repair.decodeGotoToken('A'.repeat(1024 * 1024)), null);
    assert.equal(repair.isGoogleNonCitation(`https://google.com/goto?url=${'A'.repeat(1024 * 1024)}`), true);
    for (const bad of ['!!!', '%E0%A4%A', 'CAES%ZZ', '====', '\u0000\u0001', '-_-_-_-_']) assert.doesNotThrow(() => repair.decodeGotoToken(bad));
    let deep = Buffer.concat([Buffer.from([0x0a, 20]), Buffer.from('https://acequiz.ai/x')]);
    while (deep.length < 5000) deep = Buffer.concat([Buffer.from([0x12, ...varint(deep.length)]), deep]);
    assert.doesNotThrow(() => repair.decodeGotoToken(deep.toString('base64')));
    assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
  });

  it('read time: 12 scans x 50 prompts x 6 engines with long answers, idempotent', () => {
    const para = 'Pipedrive is a CRM for small teams.Pipedrive +2[[1]](https://www.pipedrive.com/) HubSpot CRMHubSpot CRM is free. **Zoho CRM****Zoho CRM** is cheap. ';
    const make = () => Array.from({ length: 12 }, () => ({
      results: Array.from({ length: 50 }, () => ({
        platforms: ['chatgpt', 'perplexity', 'gemini', 'claude', 'ai_overview', 'ai_mode'].map((platformId) => ({
          platformId, mentioned: true, cited: false,
          brandRanking: [{ brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 40 }],
          aiResponse: para.repeat(30),
          citedUrls: [gotoProto('https://www.pipedrive.com/'), plainGoto('https://www.g2.com/')],
          sources: [{ url: gotoSealed(1), domain: 'pipedrive.com', sourceName: 'Pipedrive' }],
        })),
      })),
    }));
    const scans = make();
    const t0 = Date.now();
    repair.repairScansInPlace(scans, { ownBrand: 'pipedrive' });
    const ms = Date.now() - t0;
    assert.ok(ms < 8000, `took ${ms} ms`);
    const g = scans[0].results[0].platforms[4];
    assert.ok(!/HubSpot CRMHubSpot CRM|\*\*Zoho CRM\*\*\*\*Zoho CRM|Pipedrive \+2/.test(g.aiResponse));
    const snapshot = JSON.stringify(scans[0].results[0]);
    repair.repairScansInPlace(scans, { ownBrand: 'pipedrive' });
    assert.equal(JSON.stringify(scans[0].results[0]), snapshot);
  });
});

describe('v3 review: the migration writes in guarded batches, dry run by default, idempotent', () => {
  // In-memory stand-ins for the two models (no database).
  function fakeModels(scanCount) {
    const scans = Array.from({ length: scanCount }, (_, i) => ({
      _id: `s${i}`, trackerId: 't1', status: i === 0 ? 'running' : 'ready',
      results: [{ platforms: [{ platformId: 'ai_overview', mentioned: false, cited: false, citationCount: 1, citedUrls: [gotoProto('https://acequiz.ai/')], sources: [], aiResponse: 'AceQuiz helps.' }] }],
    }));
    const writes = [];
    const chain = (rows) => ({ select: () => ({ lean: () => ({ cursor: () => (async function* gen() { for (const r of rows) yield JSON.parse(JSON.stringify(r)); }()), then: (ok) => ok(rows) }) }) });
    const trackerModel = { find: () => chain([{ _id: 't1', domain: 'acequiz.ai', brandAliases: [], ownDomains: [] }]) };
    const model = {
      find: (q) => chain(scans.filter((s) => s.trackerId === q.trackerId && s.status !== 'running')),
      bulkWrite: async (ops) => {
        writes.push(ops.length);
        for (const op of ops) {
          const s = scans.find((x) => x._id === op.updateOne.filter._id && x.status !== 'running');
          if (!s) continue;
          for (const [k, v] of Object.entries(op.updateOne.update.$set)) {
            const [, i, , j, f] = k.split('.');
            s.results[Number(i)].platforms[Number(j)][f] = v;
          }
        }
      },
    };
    return { scans, writes, model, trackerModel };
  }

  it('dry run writes nothing; --apply writes 100 at a time; a running scan is skipped; a second run writes nothing', async () => {
    const f = fakeModels(251);
    const dry = await migration.migrate({ model: f.model, trackerModel: f.trackerModel });
    assert.equal(dry.scansChanged, 250);
    assert.deepEqual(f.writes, []);
    const applied = await migration.migrate({ apply: true, model: f.model, trackerModel: f.trackerModel });
    assert.deepEqual(f.writes, [100, 100, 50]);
    assert.equal(applied.writes, 250);
    assert.equal(f.scans[1].results[0].platforms[0].cited, true);
    assert.deepEqual(f.scans[1].results[0].platforms[0].citedUrls, ['https://acequiz.ai/']);
    assert.match(f.scans[0].results[0].platforms[0].citedUrls[0], /google\.com\/goto/);
    const again = await migration.migrate({ apply: true, model: f.model, trackerModel: f.trackerModel });
    assert.equal(again.scansChanged, 0);
    assert.deepEqual(f.writes, [100, 100, 50]);
  });
});

describe('v3 review: the live capture read from its plain text (no markdown)', () => {
  it('the trailing source chip of an element ("fasting. Johns Hopkins Medicine") goes, the prose stays', () => {
    const live = JSON.parse(JSON.stringify(require('./fixtures/dataforseo-ai-mode-live.json')));
    const top = live.tasks[0].result[0].items[0];
    delete top.markdown;
    for (const el of top.items) delete el.markdown;
    const parsed = engine.__test.parseGoogleAiResult(live);
    assert.match(parsed.answer, /cycling between designated periods of eating and fasting\.\n\n/);
    assert.ok(!/fasting\. Johns Hopkins Medicine/.test(parsed.answer), parsed.answer.slice(0, 400));
    // Prose that names a source mid-sentence stays.
    assert.match(parsed.answer, /highlighted by Harvard Health Publishing, show/);
    assert.equal(repair.stripTrailingTextChip('We use Pipedrive daily. Pipedrive is great.', ['Pipedrive']), 'We use Pipedrive daily. Pipedrive is great.');
    assert.equal(repair.stripTrailingTextChip('Plans start at $14. Pipedrive +2', ['Pipedrive']), 'Plans start at $14.');
  });
});

describe('v3 review: a long line of unclosed "[" is read in linear time', () => {
  it('link regexes and link readers never go cubic or quadratic (was: 8 KB hung the read)', () => {
    const line = `${'[A'.repeat(50000)}](https://www.g2.com/x) [a](https://www.g2.com/x) google.com/goto?url=x`;
    const t0 = Date.now();
    repair.unwrapAnswerLinks(line);
    repair.repairAnswerText(line, { platformId: 'ai_mode', sourceNames: ['G2'] });
    engine.__test.normalizeGoogleAnswer(line, []);
    engine.__test.googleAnswerHasProse(line);
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
    // Labels with "[1]" inside still read as one link.
    assert.equal(repair.unwrapAnswerLinks(`x [[1]](${plainGoto('https://www.g2.com/a')}) [[1]](${plainGoto('https://www.g2.com/a')})`), 'x [g2.com](https://www.g2.com/a)');
  });
});
