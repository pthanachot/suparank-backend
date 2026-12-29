'use strict';
/**
 * AI Audits: counting and the report (D3, D4). The rules that decide what a
 * prospect reads about its own business.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const brandProfile = require('../../src/services/aiTrackerBrandProfile');
const { buildResult, analyzeAll, analyzeOne, questionFix, professionalsIn } = require('../../src/services/visibilityAudit/result');
const { planCells } = require('../../src/services/visibilityAudit/ask');
const { toPlainText } = require('../../src/services/visibilityAudit/text');
const { ENGINE_IDS } = require('../../src/services/visibilityAudit/config');
const { CHECKS } = require('../../src/services/visibilityAudit/siteReadiness');

const INTENTS = ['best', 'urgent', 'price', 'compare', 'specific', 'specific', 'trust', 'best'];
const QUESTIONS = INTENTS.map((intent, i) => ({ id: `q${i + 1}`, text: `Question ${i + 1} about a plumber in Austin?`, intent, promptId: `p${i + 1}` }));
const INPUT = { host: 'smithplumbing.com', businessName: 'Smith Plumbing', service: 'emergency plumber', area: 'Austin, TX', countryCode: 'US' };
const url = (host, path = '/') => ({ url: `https://${host}${path}`, title: null });

/** A stored answer from markdown; `names` = what the analyzer listed. */
const ok = (markdown, names = [], citations = [], more = {}) => ({ status: 'ok', ...toPlainText(markdown), citations, from: 'app', provider: 'x', askedAt: '2026-12-23T09:14:00.000Z', analysis: { names, degraded: false }, ...more });
const rivals = (...names) => ok(`I suggest these:\n${names.map((n, i) => `${i + 1}. **${n}**: good reviews`).join('\n')}`, names);

/** `fill(key, question, engine, index)` gives each cell's answer. */
function build(fill, { input = {}, brand, site = null, engines = ENGINE_IDS, questions = QUESTIONS, lead } = {}) {
  const answers = {};
  planCells({ questions, engines }).forEach((c, i) => { const a = fill(c.key, c.questionId, c.engine, i); if (a) answers[c.key] = a; });
  const audit = { input: { ...INPUT, ...input }, questions, engines, brand, site, answers, startedAt: new Date('2026-12-23T09:00:00Z') };
  return buildResult({ audit, lead, answers, site, brand });
}
/** A website check result with the given statuses; everything else passed. */
const siteWith = (over = {}, more = {}) => {
  const checks = CHECKS.map((c) => ({ id: c.id, group: c.group, severity: c.severity, status: c.group === 'info' ? 'unknown' : 'pass', evidence: { count: 3, date: '2026-12-01' }, ...(over[c.id] || {}) }));
  const n = (s) => checks.filter((c) => c.group !== 'info' && c.status === s).length;
  return { v: 1, state: 'ok', reason: null, checks, counts: { pass: n('pass'), warn: n('warn'), fail: n('fail'), unknown: n('unknown') }, identity: {}, ...more };
};
const byKey = (...keys) => (k) => keys.includes(k);

test('score = named / measured; failed and "no AI answer" cells never count', () => {
  const r = build((k, q, e, i) => {
    if (e === 'ai_overview') return i % 2 ? { status: 'no_answer', text: '', citations: [] } : { status: 'error', text: '', citations: [] };
    if (e === 'claude') return null;
    return ['q1', 'q2', 'q3'].includes(q) && e === 'chatgpt' ? rivals('Smith Plumbing', 'Ajax Plumbing') : rivals('Ajax Plumbing', 'Radiant Plumbing');
  });
  assert.deepEqual(r.score, { value: 13, level: 'sometimes', named: 3, measured: 24 });
  assert.equal(r.headline, 'middle');
  const google = r.engines.find((e) => e.id === 'ai_overview');
  assert.deepEqual([google.asked, google.measured, google.noAnswer + google.failed], [8, 0, 8]);
  assert.equal(r.engines.find((e) => e.id === 'claude').failed, 4);
  assert.deepEqual([...new Set(r.questions.flatMap((q) => q.answers.map((a) => a.status)))].sort(), ['named', 'no_ai_answer', 'not_checked', 'not_named']);
  assert.equal(r.questions[7].answers.length, 4, 'Claude was not asked question 8');
  assert.deepEqual(r.summary, { score: 13, named: 3, measured: 24, topRival: 'Ajax Plumbing', topRivalNamed: 24, topFix: r.fixes[0].title });
});

test('levels and headlines', () => {
  const at = (n) => build((k, q, e, i) => (i < n ? rivals('Smith Plumbing', 'Ajax Plumbing') : rivals('Ajax Plumbing', 'Radiant Plumbing')));
  assert.deepEqual([at(0).headline, at(0).score.level, at(0).score.value], ['none', 'rarely', 0]);
  assert.deepEqual([at(3).score.value, at(3).score.level, at(3).headline], [8, 'rarely', 'low']);
  assert.deepEqual([at(4).score.value, at(4).score.level, at(4).headline], [11, 'sometimes', 'middle']);
  assert.deepEqual([at(15).score.value, at(15).score.level, at(15).headline], [42, 'often', 'high']);
});

test('too few answers: no report under 8 or one engine, no score under 24 or two engines', () => {
  assert.throws(() => build((k, q, e, i) => (i < 7 ? rivals('Ajax Plumbing') : { status: 'error' })), { code: 'TOO_FEW_ANSWERS' });
  assert.throws(() => build((k, q, e) => (e === 'chatgpt' ? rivals('Ajax Plumbing') : null)), { code: 'TOO_FEW_ANSWERS' });
  assert.throws(() => build(() => ({ status: 'no_answer' })), { code: 'TOO_FEW_ANSWERS' });
  const two = build((k, q, e) => (e === 'chatgpt' || e === 'gemini' ? rivals('Ajax Plumbing') : null));
  assert.deepEqual([two.headline, two.score.value, two.score.level, two.score.measured], ['not_enough', null, null, 16]);
});

test('advice without any business is its own story', () => {
  const r = build(() => ok('Ask for a licence, compare three quotes and read reviews on Yelp and Angi.', ['Yelp', 'Angi']));
  assert.deepEqual([r.headline, r.score.value, r.businessesNamed, r.rivals.length, r.sources.length, r.openQuestions.length], ['no_business', 0, 0, 0, 0, 0]);
  assert.ok(r.proof.text);
  assert.equal(r.fixes[0].id, 'first_answer');
});

test('a name the analyzer missed is still found in the text', () => {
  const r = build(() => ok('Locals like Smith Plumbing and Ajax Plumbing.', ['Ajax Plumbing']));
  assert.equal(r.score.named, 36);
  const degraded = build(() => ({ ...ok('Locals like Smith Plumbing.'), analysis: { names: [], degraded: true } }));
  assert.equal(degraded.score.named, 36);
});

test('Austin Dental Care is a rival of Austin Dental, not the same business', () => {
  const input = { host: 'austindental.com', businessName: 'Austin Dental', service: 'dentist' };
  const r = build(() => rivals('Austin Dental Care', 'Smile Studio'), { input });
  assert.equal(r.score.named, 0);
  assert.deepEqual(r.rivals.map((x) => x.name), ['Austin Dental Care', 'Smile Studio']);
  const both = build(() => rivals('Austin Dental Care', 'Austin Dental'), { input });
  assert.equal(both.score.named, 36);
  assert.deepEqual(both.rivals.map((x) => x.name), ['Austin Dental Care']);
  const kinds = both.proof.spans.map((s) => [s.kind, both.proof.text.slice(s.start, s.end)]);
  assert.deepEqual(kinds, [['rival', 'Austin Dental Care'], ['you', 'Austin Dental']]);
});

test('people who are the business count, as prospect and as rival', () => {
  const text = '1. Dr. Jane Smith, DDS: gentle\n2. Maria Lopez, DMD - fast\n3. Smile Studio (Dr. John Lee)\nAsk Dr. Phil Good questions.';
  const input = { host: 'drjanesmith.com', businessName: 'Dr. Jane Smith', service: 'dentist' };
  const r = build(() => ok(text, ['Smile Studio']), { input });
  assert.equal(r.score.named, 36);
  assert.deepEqual(r.rivals.map((x) => x.name).sort(), ['Maria Lopez, DMD', 'Smile Studio']);
  assert.deepEqual(professionalsIn(text, ['Smile Studio']), ['Dr. Jane Smith', 'Maria Lopez, DMD']);
});

test('directories, the press, review sites, licence boards and kinds of business are never rivals', () => {
  const r = build(() => rivals('Yelp', 'Yelp Austin', "Angi (formerly Angie's List)", 'HomeAdvisor', 'Better Business Bureau', 'Google Maps', 'Forbes', 'Texas State Board of Plumbing Examiners', 'Local plumbers', 'Plumber', 'ChatGPT', 'Ajax Plumbing'));
  assert.deepEqual(r.rivals.map((x) => x.name), ['Ajax Plumbing']);
  assert.equal(r.businessesNamed, 1);
});

test('one business with several spellings is one row, counted once per answer', () => {
  const r = build((k, q, e, i) => (i % 2 ? rivals('Radiant Plumbing & Air Conditioning', 'Joe Smith Plumbing') : rivals('Radiant Plumbing', 'Smith & Sons Plumbing')));
  assert.equal(r.score.named, 0, 'three different Smiths');
  assert.deepEqual(r.rivals.map((x) => [x.name, x.named, x.percent, x.ahead]), [['Radiant Plumbing', 36, 100, true], ['Smith & Sons Plumbing', 18, 50, true], ['Joe Smith Plumbing', 18, 50, true]]);
});

test('a rival needs 2 answers once three have them, and "ahead" needs a clear gap', () => {
  const r = build((k, q, e, i) => {
    const names = ['Ajax Plumbing'];
    if (i < 6) names.push('Smith Plumbing');
    if (i < 12) names.push('Bolt Plumbing');
    if (i < 9) names.push('Crane Plumbing');
    if (i === 0) names.push('Once Plumbing');
    return rivals(...names);
  });
  assert.deepEqual(r.rivals.map((x) => [x.name, x.ahead]), [['Ajax Plumbing', true], ['Bolt Plumbing', true], ['Crane Plumbing', false]]);
  assert.equal(r.businessesNamed, 4);
  assert.deepEqual(r.rivalsAll.map((x) => [x.name, x.listed]).pop(), ['Once Plumbing', false], 'the agency can hide it too');
  const few = build((k, q, e, i) => rivals('Ajax Plumbing', ...(i === 0 ? ['Once Plumbing'] : [])));
  assert.deepEqual(few.rivals.map((x) => x.name), ['Ajax Plumbing', 'Once Plumbing']);
});

test('the proof answer follows the fixed rule, not the worst case', () => {
  const named = rivals('Smith Plumbing', 'Ajax Plumbing', 'Bolt Plumbing');
  const plain = (n) => rivals(...['Ajax Plumbing', 'Bolt Plumbing', 'Crane Plumbing'].slice(0, n));
  // q1 is the clearest intent but names the prospect; gemini comes after chatgpt; q3 is later.
  let r = build((k) => (byKey('q1_chatgpt')(k) ? named : byKey('q1_gemini', 'q3_chatgpt')(k) ? plain(2) : byKey('q1_perplexity')(k) ? plain(3) : plain(1)));
  assert.deepEqual([r.proof.questionId, r.proof.engine, r.proof.status], ['q1', 'gemini', 'not_named']);
  // The second "best" question comes before "urgent".
  r = build((k) => (byKey('q2_chatgpt', 'q8_gemini')(k) ? plain(2) : plain(1)));
  assert.equal(r.proof.questionId, 'q8');
  // Named everywhere: then a named answer.
  r = build(() => named);
  assert.deepEqual([r.proof.questionId, r.proof.engine, r.proof.status], ['q1', 'chatgpt', 'named']);
  // The visitor's own question is the last choice.
  r = build(() => plain(2), { questions: [{ id: 'q1', text: 'Mine in Austin?', intent: 'custom' }, ...QUESTIONS.slice(1)] });
  assert.equal(r.proof.questionId, 'q8');
});

test('highlights index into the stored text and never overlap', () => {
  const r = build(() => ok('**Smith Plumbing** beats [Ajax Plumbing](https://ajaxplumbing.com). Ajax Plumbing Supply \u2014 no.\n\nSmith Plumbing again, see smithplumbing.com.', ['Smith Plumbing', 'Ajax Plumbing']));
  const spans = r.spansByKey.q1_chatgpt;
  let last = 0;
  for (const s of spans) {
    assert.ok(s.start >= last && s.end > s.start);
    last = s.end;
  }
  const words = spans.map((s) => r.proof.text.slice(s.start, s.end));
  assert.deepEqual(words.filter((w) => /mith/.test(w)), ['Smith Plumbing', 'Smith Plumbing', 'smithplumbing.com']);
  assert.ok(spans.every((s) => s.name === (s.kind === 'you' ? 'Smith Plumbing' : 'Ajax Plumbing')));
});

test('sources: only answers that named others and not the prospect', () => {
  const cites = [url('www.yelp.com', '/biz/ajax-plumbing-austin'), url('m.yelp.com', '/search'), url('www.ajaxplumbing.com'), url('austin.eater.com', '/plumbers'), url('smithplumbing.com', '/faq')];
  const r = build((k, q, e) => (e === 'chatgpt'
    ? ok('Smith Plumbing', ['Smith Plumbing'], [url('only-here.com'), { url: 'https://www.angi.com/companylist/smith-plumbing-austin', title: null }])
    : { ...rivals('Ajax Plumbing', 'Bolt Plumbing'), citations: e === 'gemini' ? [...cites, url('angi.com', '/x')] : cites }));
  assert.deepEqual(r.sources.map((s) => [s.host, s.answers, s.kind, s.you]), [
    ['ajaxplumbing.com', 28, 'rival', 'not_seen'], ['eater.com', 28, 'directory', 'not_seen'],
    ['yelp.com', 28, 'directory', 'not_seen'], ['angi.com', 8, 'directory', 'seen'],
  ], 'most used first, then the address; the own site is not in the list');
  assert.deepEqual(r.ownSite, { host: 'smithplumbing.com', answers: 28 }, 'AI used the own site and did not name it');
  assert.deepEqual(r.sources.find((s) => s.host === 'yelp.com').pages.map((p) => p.url), [cites[0].url, cites[1].url]);
});

test('a listing of "Austin Dental Care" does not mean Austin Dental was seen', () => {
  const r = build(() => ({ ...rivals('Austin Dental Care', 'Smile Studio'), citations: [url('yelp.com', '/biz/austin-dental-care-austin'), url('healthgrades.com', '/austin-dental')] }), { input: { host: 'austindental.com', businessName: 'Austin Dental', service: 'dentist' } });
  assert.deepEqual(Object.fromEntries(r.sources.map((s) => [s.host, s.you])), { 'yelp.com': 'not_seen', 'healthgrades.com': 'seen' });
});

test('fixes: site block first, then listings, content, trust; at most 3; each with what we saw', () => {
  const fill = () => ({ ...rivals('Ajax Plumbing', 'Bolt Plumbing'), citations: [url('yelp.com', '/biz/ajax'), url('reddit.com', '/r/austin')] });
  const site = siteWith({
    search_bots: { status: 'fail', evidence: { names: ['OAI-SearchBot'], managed: false, code: 'User-agent: OAI-SearchBot\nAllow: /' } },
    service_place: { status: 'warn', evidence: { missing: ['service'] } }, trust: { status: 'warn', evidence: { missing: ['about', 'phone'] } },
  });
  const r = build(fill, { site });
  assert.deepEqual(r.fixes.map((f) => [f.id, f.area]), [['search_bots', 'access'], ['listings', 'listings'], ['open_q1', 'content']]);
  assert.match(r.fixes[0].saw, /robots\.txt/);
  assert.match(r.fixes[0].code, /Allow: \//);
  assert.match(r.fixes[1].saw, /yelp\.com in 36 answers/);
  assert.match(r.fixes[1].saw, /page titles do not show your name\. We did not open the pages/);
  assert.doesNotMatch(r.fixes[1].saw, /did not see you/, 'nobody opened the page');
  assert.doesNotMatch(r.fixes[1].saw, /reddit/, 'nobody can claim a profile there');
  assert.match(r.fixes[2].saw, /Question 1 about a plumber in Austin\?" AI named Ajax Plumbing and Bolt Plumbing and not you/);
  assert.ok(r.fixes.every((f) => f.title && f.saw && f.action && f.help === null));

  const calm = build(() => ({ ...rivals('Smith Plumbing', 'Ajax Plumbing') }), { site: siteWith({ trust: { status: 'warn', evidence: { missing: ['about', 'phone'] } }, business_schema: { status: 'warn', evidence: {} } }) });
  assert.deepEqual(calm.fixes.map((f) => f.id), ['trust', 'business_schema']);
  assert.match(calm.fixes[1].code, /"name":"Smith Plumbing"/);
});

test('named often: the open questions come first', () => {
  const r = build((k, q) => ({ ...(['q5', 'q6'].includes(q) ? rivals('Ajax Plumbing', 'Bolt Plumbing') : rivals('Smith Plumbing', 'Ajax Plumbing')), citations: [url('yelp.com')] }), { site: siteWith() });
  assert.equal(r.headline, 'high');
  assert.deepEqual(r.openQuestions, [{ id: 'q5', text: QUESTIONS[4].text, rivals: ['Ajax Plumbing', 'Bolt Plumbing'], more: 0 }, { id: 'q6', text: QUESTIONS[5].text, rivals: ['Ajax Plumbing', 'Bolt Plumbing'], more: 0 }]);
  assert.deepEqual(r.fixes.map((f) => f.id), ['open_q5', 'listings'], 'two questions are one fix');
  assert.equal(r.fixes[0].title, 'Answer these questions on your site');
  assert.deepEqual(r.fixes[0].questionIds, ['q5', 'q6']);
  assert.match(r.fixes[0].saw, /We asked "Question 5 .*and not you\. We also asked "Question 6 .*and not you\.$/);
  assert.match(r.fixes[0].action, /If your site has the answer already, make it easier to find/);
});

test('the words of a question fix can be written again without hidden names', () => {
  const q = { id: 'q1', text: 'Who is good in Austin?', rivals: ['Ajax Plumbing', 'Bolt Plumbing'] };
  assert.equal(questionFix(q, 'Austin').saw, 'We asked "Who is good in Austin?" AI named Ajax Plumbing and Bolt Plumbing and not you.');
  assert.equal(questionFix({ ...q, rivals: [] }, null).saw, 'We asked "Who is good in Austin?" AI named other businesses and not you.');
});

test('a site that refused us is not called broken', () => {
  const unknown = Object.fromEntries(CHECKS.map((c) => [c.id, { status: 'unknown', evidence: {} }]));
  const r = build(() => rivals('Smith Plumbing', 'Ajax Plumbing'), { site: siteWith(unknown, { state: 'blocked', reason: 'BOT_PROTECTION' }) });
  assert.deepEqual([r.readiness.state, r.readiness.checks.length, r.readiness.counted], ['blocked', 0, 0]);
  assert.deepEqual(r.fixes.map((f) => f.id), ['site_blocked']);
  assert.match(r.fixes[0].saw, /may be let in/);
});

test('the same audit gives the same report, whatever the order of its answers', () => {
  const fill = (k, q, e, i) => ({ ...rivals(...['Ajax Plumbing', 'Bolt Plumbing', 'Crane Plumbing', 'Smith Plumbing'].slice(i % 4)), citations: [url(`site${i % 5}.com`), url('yelp.com')] });
  const one = build(fill);
  assert.deepEqual(build(fill), one);
  const answers = {};
  planCells({ questions: QUESTIONS, engines: ENGINE_IDS }).forEach((c, i) => { answers[c.key] = fill(c.key, c.questionId, c.engine, i); });
  const reversed = Object.fromEntries(Object.entries(answers).reverse());
  const audit = { input: INPUT, questions: QUESTIONS, engines: [...ENGINE_IDS].reverse(), startedAt: '2026-12-23T09:00:00Z' };
  assert.deepEqual(buildResult({ audit, answers: reversed }), one);
  assert.equal(one.checkedAt, '2026-12-23T09:14:00.000Z');
  assert.equal(one.scoringVersion, 1);
  assert.ok(Number.isInteger(one.trackerScore));
});

test('the check time is the last answer, also when the database gives dates', () => {
  // Sorted as text, "Wed Dec 23" comes after "Thu Dec 24".
  const r = build((k, q, e, i) => ({ ...rivals('Ajax Plumbing'), askedAt: i === 5 ? new Date('2026-12-24T01:00:00Z') : i === 6 ? 'soon' : new Date('2026-12-23T09:00:00Z') }));
  assert.equal(r.checkedAt, '2026-12-24T01:00:00.000Z');
  assert.equal(r.proof.askedAt, '2026-12-23T09:00:00.000Z');
});

test('the paid API is never shown as the app', () => {
  const r = build((k, q, e) => ({ ...rivals('Ajax Plumbing', 'Bolt Plumbing'), from: e === 'chatgpt' || e === 'claude' || e === 'perplexity' ? 'api' : 'app' }));
  assert.deepEqual(r.engines.map((e) => [e.label, e.from]), [['ChatGPT (API)', 'api'], ['Gemini', 'app'], ['Google AI Overviews', 'app'], ['Perplexity', 'api'], ['Claude', 'api']]);
  assert.equal(r.proof.engineLabel, 'ChatGPT (API)');
});

test('no long dash, no platform name and no promise in any text of the report', () => {
  const site = siteWith({ firewall: { status: 'warn', evidence: {} }, freshness: { status: 'warn', evidence: { year: 2021 } } });
  const r = build(() => ok('Ajax Plumbing \u2014 best', ['Ajax Plumbing', 'Bolt Plumbing'], [{ url: 'https://yelp.com/a', title: 'Top 10 \u2013 Yelp' }]), { site, input: { service: 'plumber \u2014 24/7' }, lead: { email: 'a@b.com', phone: '555' } });
  const all = JSON.stringify(r);
  assert.doesNotMatch(all, /[\u2013\u2014]/);
  assert.doesNotMatch(all, /suparank|a@b\.com|better than you|guarantee/i);
});

test('names that were "0 of 36" by mistake, and never as their own rival', () => {
  const cases = [
    ['J&J Plumbing', 'jjplumbing.com', 'J&J Plumbing & Heating', 'plumber', false],
    ['Reliable Plumbing', 'reliableplumbing.com', 'Reliable Plumbing & Drain', 'plumber', false],
    ['Austin Plumbing', 'austinplumbing.com', 'Austin Plumbing Services', 'plumber', false],
    ['Kim Dental', 'kimdental.com', 'Kim Family Dentistry', 'dentist', true],
    ['Smith Law', 'smithlaw.com', 'Smith Attorneys', 'lawyer', true],
    ['5 Star Plumbing', '5starplumbing.com', 'Five Star Plumbing', 'plumber', false],
  ];
  for (const [businessName, host, inAnswer, service, cited] of cases) {
    const r = build(() => ({ ...rivals(inAnswer, 'Zenith Partners'), citations: cited ? [url(host)] : [] }), { input: { businessName, host, service } });
    assert.equal(r.score.named, 36, businessName);
    assert.deepEqual(r.rivals.map((x) => x.name), ['Zenith Partners'], businessName);
    assert.equal(r.ownSite, null);
  }
});

test('a branch in another city, another trade, a longer Thai name: rivals, not the prospect', () => {
  const cases = [
    [{ businessName: 'Mr. Rooter Plumbing of Austin', host: 'mrrooter.com' }, 'Mr. Rooter Plumbing of Dallas'],
    [{ businessName: 'Mr. Electric of San Antonio', host: 'mrelectric.com', service: 'electrician', area: 'San Antonio, TX' }, 'Mr. Electric of Austin'],
    [{ businessName: 'Summit Roofing', host: 'summit.com', service: 'roofer' }, 'Summit Dental'],
    [{ businessName: 'สไมล์คลินิก', host: 'smileclinic.co.th', service: 'ทำฟัน', area: 'กรุงเทพ', countryCode: 'TH' }, 'บางกอกสไมล์คลินิก'],
  ];
  for (const [input, inAnswer] of cases) {
    const r = build(() => rivals(inAnswer), { input });
    assert.equal(r.score.named, 0, inAnswer);
    assert.deepEqual(r.rivals.map((x) => [x.name, x.named]), [[inAnswer, 36]]);
    assert.ok(r.proof.spans.every((s) => s.kind === 'rival'));
  }
});

test('people who work at a listed business are not rivals', () => {
  const text = '1. **Smile Studio**\n   - Dr. John Lee leads the team\n- Dr. Ann Fox: friendly\n2. **Castle Dental**\n   - Dr. Amy Wong: gentle\n\nDr. Paul Ray leads the clinic downtown.';
  const input = { host: 'smilestudio.com', businessName: 'Smile Studio', service: 'dentist' };
  const r = build(() => ok(text, ['Smile Studio', 'Castle Dental']), { input });
  assert.deepEqual([r.rivals.map((x) => x.name), r.businessesNamed], [['Castle Dental'], 1]);
  const bullets = ok('**Smile Studio**\n\n- Dr. John Lee leads the team\n\n**Castle Dental**\n- Dr. Amy Wong: gentle').text;
  assert.deepEqual(professionalsIn(bullets, ['Smile Studio', 'Castle Dental']), []);
  assert.deepEqual(professionalsIn(ok('Good dentists:\n- Dr. John Lee: gentle\n- Dr. Amy Wong').text, []), ['Dr. John Lee', 'Dr. Amy Wong']);
  assert.deepEqual(professionalsIn('Dr. John Lee\nDr. Amy Wong, DDS', []), ['Dr. John Lee', 'Dr. Amy Wong']);
  assert.deepEqual(professionalsIn(ok('| Name | Price |\n|---|---|\n| Castle Dental | $90 |\n| Dr. Amy Wong | $80 |').text, ['Castle Dental']), ['Dr. Amy Wong']);
  assert.deepEqual(professionalsIn(ok('## Dr. John Lee\nGentle.\n\n## Dr. Amy Wong, DDS\nFast.').text, []), ['Dr. John Lee', 'Dr. Amy Wong']);
});

test('towns in Maryland and Washington DC are not doctors', () => {
  const text = '1. Ajax Plumbing\nSilver Spring, MD 20910\n2. Bolt Plumbing\nCollege Park, MD 20740\n- Downtown Washington, DC';
  const r = build(() => ok(text, ['Ajax Plumbing', 'Bolt Plumbing', 'Silver Spring, MD']), { input: { area: 'Silver Spring, MD' } });
  assert.deepEqual(r.rivals.map((x) => x.name), ['Ajax Plumbing', 'Bolt Plumbing']);
  assert.deepEqual(professionalsIn('1. Silver Spring, MD\n2. John Smith, MD', [], { service: 'plumber' }), []);
  assert.deepEqual(professionalsIn('1. Silver Spring, MD 20910\n2. John Smith, MD', [], { service: 'dermatologist' }), ['John Smith, MD']);
});

test('one rival stays one, two rivals stay two', () => {
  const split = build((k, q, e, i) => rivals(['S&J Plumbing', 'S&J Plumbing & Drain', 'S&J Plumbing'][i % 3], ['Castle Dental', 'Castle Dentistry'][i % 2], ['Austin Family Dental', 'Austin Family Dentistry', 'Austin Family Dental Care'][i % 3]));
  assert.deepEqual(split.rivals.map((x) => x.named), [36, 36, 36]);
  // The tracker returns only the longer name of the two.
  const folded = build(() => ok('1. **Capital Plumbing**: good\n2. **Capital City Plumbing**: fast\n3. **Ajax Plumbing**', ['Capital City Plumbing', 'Ajax Plumbing']));
  assert.deepEqual(folded.rivals.map((x) => x.name).sort(), ['Ajax Plumbing', 'Capital City Plumbing', 'Capital Plumbing']);
  const plain = build(() => ok('1. **Austin Plumbing**: good\n2. **Austin Plumbing Pros**: fast', ['Austin Plumbing Pros']));
  assert.deepEqual(plain.rivals.map((x) => x.name).sort(), ['Austin Plumbing', 'Austin Plumbing Pros']);
  const service = build(() => ok('**Ajax Drain Cleaning**\n- Drain Cleaning: $200\n- Ajax: open late', ['Ajax Drain Cleaning']));
  assert.deepEqual(service.rivals.map((x) => x.name), ['Ajax Drain Cleaning'], 'a service is not a business');
});

test('open questions count every rival and say how many are left out', () => {
  const eight = ['Ajax', 'Bolt', 'Crane', 'Delta', 'Eagle', 'Falcon', 'Gator', 'Hilltop'].map((n) => `${n} Plumbing`);
  const r = build(() => rivals(...eight));
  assert.deepEqual(r.openQuestions[0].rivals, eight.slice(0, 5));
  assert.equal(r.openQuestions[0].more, 3);
  assert.deepEqual(r.rivals.map((x) => x.openQuestions), Array(8).fill(8));
  assert.equal(r.rivalsAll[7].openQuestions, 8);
  const some = build((k, q) => rivals('Ajax Plumbing', ...(q === 'q1' ? ['Smith Plumbing'] : q === 'q2' ? ['Bolt Plumbing'] : [])));
  assert.deepEqual(some.rivals.map((x) => [x.name, x.openQuestions]), [['Ajax Plumbing', 7], ['Bolt Plumbing', 1]]);
});

test('a page is "seen" only when whole words of its address or title are the name', () => {
  const youAt = (input, ...pages) => {
    const r = build(() => ({ ...rivals('Zenith Partners'), citations: pages }), { input });
    return r.sources.map((s) => s.you);
  };
  const bloom = { businessName: 'Bloom', host: 'bloom.com', service: 'florist' };
  assert.deepEqual(youAt(bloom, url('yelp.com', '/search/bloomington-florists')), ['not_seen']);
  assert.deepEqual(youAt(bloom, url('angi.com', '/blooming-flowers-guide')), ['not_seen']);
  assert.deepEqual(youAt(bloom, url('yelp.com', '/biz/bloom-austin')), ['seen']);
  const summit = { businessName: 'Summit Roofing', host: 'summitroofing.com', service: 'roofer' };
  assert.deepEqual(youAt(summit, { ...url('angi.com', '/co/summit-roofing.htm'), title: 'Best Roofers in Summit, CO' }), ['not_seen']);
  assert.deepEqual(youAt(summit, url('yelp.com', '/biz/summit-roofing-austin-2')), ['seen']);
  assert.deepEqual(youAt({ businessName: 'Smith & Sons Plumbing', host: 'smithandsons.com' }, url('yelp.com', '/biz/smith-and-sons-plumbing-austin')), ['seen']);
});

test('"I could not find Smith Plumbing" is not a mention and not a rival', () => {
  const r = build(() => ok('I could not find reviews for a business named Smith Plumbing.\n1. Ajax Plumbing: good', ['Smith Plumbing', 'Ajax Plumbing']));
  assert.equal(r.score.named, 0);
  assert.deepEqual(r.rivals.map((x) => x.name), ['Ajax Plumbing']);
});

test('the report never tells a business to ask a competitor for a listing', () => {
  const law = { businessName: 'Harlow Reed Law', host: 'harlowreed.com', service: 'injury lawyer' };
  for (const page of [url('johnsonandlee.com'), { url: 'https://denverinjury.com/', title: 'Denver injury lawyers | Johnson & Lee' }, { url: 'https://denverinjury.com/team', title: 'Our team | Johnson & Lee LLP' }]) {
    const r = build(() => ({ ...rivals('Johnson & Lee LLP', 'Zenith Partners'), citations: [page] }), { input: law });
    assert.deepEqual(r.sources.map((s) => s.kind), ['rival'], page.url);
    assert.ok(!r.fixes.some((f) => f.area === 'listings'), page.url);
  }
  const other = build(() => ({ ...rivals('Johnson & Lee LLP'), citations: [url('austinguide.com', '/lawyers')] }), { input: law });
  const fix = other.fixes.find((f) => f.id === 'mentions');
  assert.match(fix.action, /If a site lists businesses like yours, ask how to get on it/);
  assert.doesNotMatch(fix.action, /Ask the site to add yours/);
});

test('two open questions are one fix, and the free place goes to the next one', () => {
  const site = siteWith({ service_place: { status: 'warn', evidence: { missing: ['service'] } }, trust: { status: 'warn', evidence: { missing: ['about', 'phone'] } } });
  const r = build(() => rivals('Ajax Plumbing', 'Bolt Plumbing'), { site });
  assert.deepEqual(r.fixes.map((f) => f.id), ['open_q1', 'service_place', 'trust']);
  assert.equal(new Set(r.fixes.map((f) => f.title)).size, 3);
});

test('shops, newspapers and forums are not rivals', () => {
  const r = build(() => rivals('Home Depot', 'Austin Chronicle', 'Reddit r/Austin', 'Ajax Plumbing'));
  assert.deepEqual(r.rivals.map((x) => x.name), ['Ajax Plumbing']);
});

// ─── analyzeAll ─────────────────────────────────────────────────────────────

const answersFor = () => Object.fromEntries(planCells({ questions: QUESTIONS, engines: ENGINE_IDS }).map((c) => [c.key, ok('Ajax Plumbing is good')]));
const listed = (n) => ({ brandRanking: [{ brandName: n, isTargetBrand: false, mentionCount: 1 }] });

test('analyzeAll reads each question once, in the look-alike scope', async () => {
  const calls = [];
  const answers = answersFor();
  answers.q1_gemini = { status: 'error' };
  const analyses = await analyzeAll({
    questions: QUESTIONS, answers, brand: { name: 'Smith Plumbing', lookalikes: ['Smith Plumbing Dallas'] }, input: INPUT, ctx: { organizationId: 'o' },
    deps: { analyzeAnswersBatch: async (items, query, target, domain, ctx) => {
      calls.push({ items, query, target, domain, ctx, profile: brandProfile.activeProfile() });
      return items.map(() => listed('Ajax Plumbing'));
    } },
  });
  assert.equal(calls.length, 8);
  assert.equal(Object.keys(analyses).length, 35);
  assert.deepEqual(analyses.q2_gemini, { names: ['Ajax Plumbing'], degraded: false });
  assert.equal(calls[0].items.length, 4);
  assert.deepEqual([calls[0].target, calls[0].domain, calls[0].ctx.ledgerAction, calls[0].ctx.promptId], ['smithplumbing', 'smithplumbing.com', 'visibility_audit', 'p1']);
  assert.deepEqual(calls[0].profile.ignoreNames, ['Smith Plumbing Dallas']);
  const r = buildResult({ audit: { input: INPUT, questions: QUESTIONS, engines: ENGINE_IDS }, answers: { ...answersFor(), q1_gemini: { status: 'error' } }, analyses });
  assert.equal(r.rivals[0].named, 35);
});

test('what was read early is not asked again, and "too many unread" counts the whole audit', async () => {
  const answers = answersFor();
  const asked = [];
  const reads = (bad) => async (items, q) => { asked.push(q); return items.map(() => (bad.includes(q) ? { brandRanking: [], fallback: true } : listed('Ajax Plumbing'))); };
  const texts = QUESTIONS.map((q) => q.text);
  const about = { answers, input: INPUT };
  const early = {};
  for (const question of QUESTIONS.slice(0, 6)) Object.assign(early, await analyzeOne({ question, ...about, deps: { analyzeAnswersBatch: reads([texts[0]]) } }));
  assert.deepEqual(asked, texts.slice(0, 6));
  assert.equal(early.q1_chatgpt.degraded, true);

  // The last two stay unread: 8 of 36 is little, 8 of the 8 that are left would stop the report.
  asked.length = 0;
  const all = await analyzeAll({ questions: QUESTIONS, ...about, early, deps: { analyzeAnswersBatch: reads(texts.slice(6)) } });
  assert.deepEqual(asked, [texts[6], texts[7], texts[0], texts[6], texts[7]], 'the first try of the rest, then the second try of all that is unread');
  assert.equal(Object.keys(all).length, 36);
  assert.equal(all.q1_chatgpt.degraded, false);
  assert.equal(all.q8_gemini.degraded, true);
  assert.equal(early.q1_chatgpt.degraded, true, 'the given object is not changed');

  // Unread ones of both parts count together.
  await assert.rejects(analyzeAll({ questions: QUESTIONS, ...about, early, deps: { analyzeAnswersBatch: reads([texts[0], texts[6], texts[7]]) } }), { code: 'ANALYSIS_FAILED' });
});

test('unread answers are read again, and too many of them stop the report', async () => {
  let n = 0;
  const flaky = async (items) => { n += 1; return items.map(() => (n <= 8 ? { brandRanking: [], fallback: true } : listed('Ajax Plumbing'))); };
  const fine = await analyzeAll({ questions: QUESTIONS, answers: answersFor(), input: INPUT, deps: { analyzeAnswersBatch: flaky } });
  assert.ok(Object.values(fine).every((a) => !a.degraded));
  const down = async (items) => items.map(() => ({ brandRanking: [], fallback: true }));
  await assert.rejects(analyzeAll({ questions: QUESTIONS, answers: answersFor(), input: INPUT, deps: { analyzeAnswersBatch: down } }), { code: 'ANALYSIS_FAILED' });
  const partly = async (items, q) => items.map(() => (q === QUESTIONS[0].text ? { fallback: true } : listed('Ajax Plumbing')));
  assert.equal((await analyzeAll({ questions: QUESTIONS, answers: answersFor(), input: INPUT, deps: { analyzeAnswersBatch: partly } })).q1_chatgpt.degraded, true);
});
