'use strict';
/**
 * What leaves the server for a prospect (aud/SPEC.md sections 3 and 4): the
 * exact fields of the contract, no hidden rival anywhere, honest progress.
 * Pure, no database.
 */
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const config = require('../../src/services/visibilityAudit/config');
const view = require('../../src/services/visibilityAudit/publicView');

const HIDDEN = 'Radiant Plumbing';
const T0 = Date.parse('2026-12-10T10:00:00Z');
const PROOF_TEXT = 'Try Radiant Plumbing first, then Moss Heating.';
const brand = { isCustom: true, name: 'Northwind', logoUrl: '', faviconUrl: '', primaryColor: '#0F766E', poweredBy: null, contactEmail: 'hello@northwind.test', privacyUrl: 'https://northwind.test/privacy' };
const publicBrand = { name: 'Northwind', logoUrl: '', faviconUrl: '', primaryColor: '#0F766E', poweredBy: null, isCustom: true };
const page = {
  slug: 'northwind', headline: '', subheadline: null, legalName: 'Northwind LLC', privacyUrl: 'https://northwind.test/p', replyToEmail: 'team@northwind.test',
  bookingUrl: 'https://calendly.com/northwind', bookingLabel: '', offer: { title: 'AI setup', body: 'We fix it.', price: '$500' },
  services: { access: 'We open your site to AI.', mentions: '' }, webhook: { url: 'https://hooks.test/secret', secretEnc: 'SECRET' }, publicDailyCap: 20, live: true, secretField: 'SECRET',
};

const spans = [{ start: 4, end: 20, kind: 'rival', name: HIDDEN }, { start: 33, end: 45, kind: 'rival', name: 'Moss Heating' }];
const citations = [
  { url: 'https://www.yelp.com/search?find=plumbers', title: 'Best plumbers in Austin' },
  { url: 'https://www.yelp.com/biz/radiant-plumbing-austin', title: null },
  { url: 'https://radiantplumbing.com/about', title: 'About us' },
  { url: 'https://austinblog.test/list', title: 'Why we love Radiant Plumbing' },
];
const withHost = (c) => ({ ...c, host: new URL(c.url).hostname.replace(/^www\./, '') });

function auditOf(over = {}) {
  return {
    _id: 'a1', organizationId: 'o1', leadId: 'l1', source: 'agency', status: 'done', revealMode: 'page', stage: 'done', finishedAt: new Date(T0),
    input: { host: 'smithplumbing.com', service: 'plumber', area: 'Austin', countryCode: 'US' },
    funding: { state: 'settled', transactionId: 'SECRET' }, reportTokenEnc: 'SECRET', runToken: 'SECRET',
    edits: { note: ' Hello Dana ', videoUrl: 'javascript:alert(1)', hiddenRivals: [] },
    answers: {
      q1_chatgpt: { status: 'ok', text: PROOF_TEXT, citations, from: 'app', provider: 'SECRET', askedAt: '2026-12-10T09:59:00.000Z', analysis: { names: [HIDDEN] } },
      q1_ai_overview: { status: 'no_ai_answer', text: '', citations: [], askedAt: '2026-12-10T09:59:00.000Z' },
      q1_gemini: { status: 'error', text: '', citations: [] },
    },
    result: {
      business: { name: 'Smith Plumbing', host: 'smithplumbing.com', service: 'plumber', area: 'Austin', country: 'United States', secret: 'SECRET' },
      checkedAt: '2026-12-10T10:00:00.000Z', headline: 'low',
      score: { value: 6, level: 'rarely', named: 2, measured: 36, formula: 'SECRET' },
      engines: [{ id: 'chatgpt', label: 'ChatGPT', asked: 8, measured: 8, named: 1, noAnswer: 0, failed: 0, from: null, cost: 'SECRET' }],
      questions: [{ id: 'q1', text: 'Who is a good plumber in Austin?', promptId: 'SECRET', answers: [
        { engine: 'chatgpt', status: 'not_named', raw: 'SECRET' }, { engine: 'ai_overview', status: 'no_ai_answer' }, { engine: 'gemini', status: 'failed' }] }],
      proof: { questionId: 'q1', question: 'Who is a good plumber in Austin?', engine: 'chatgpt', engineLabel: 'ChatGPT', status: 'not_named', text: PROOF_TEXT, spans, sources: citations.map(withHost), askedAt: '2026-12-10T09:59:00.000Z', provider: 'SECRET' },
      rivals: [],
      rivalsAll: [
        { name: HIDDEN, named: 19, percent: 53, ahead: 9, listed: true },
        { name: 'Moss Heating', named: 11, percent: 31, ahead: 5, listed: true },
        { name: 'One Off Drains', named: 1, percent: 3, ahead: 0, listed: false },
        ...Array.from({ length: 9 }, (_, i) => ({ name: `Rival ${i}`, named: 9 - i, percent: 10, ahead: 0, listed: true })),
      ],
      businessesNamed: 14,
      sources: [
        { host: 'yelp.com', answers: 9, kind: 'reviews', you: false, pages: citations.slice(0, 2) },
        { host: 'radiantplumbing.com', answers: 4, kind: 'business', you: false, pages: [citations[2]] },
      ],
      readiness: { state: 'ok', stateText: 'We read your site.', passed: 9, counted: 12, unknown: 1, raw: 'SECRET', checks: [{ id: 'robots', group: 'access', status: 'fail', title: 't', detail: 'd', fix: 'f', code: null, evidence: 'SECRET' }] },
      fixes: [
        { id: 'robots', area: 'access', title: 'Open the site', saw: 'Your site blocks AI.', action: 'Change robots.txt.', code: 'User-agent: *', weight: 'SECRET' },
        { id: 'open_q1', area: 'mentions', title: 'Get named', saw: `AI names ${HIDDEN} and Moss Heating.`, action: 'Write a page.', code: null },
        { id: 'open_q2', area: 'mentions', title: 'Get named', saw: `AI names ${HIDDEN}.`, action: 'Write a page.', code: null },
      ],
      openQuestions: [{ id: 'q1', text: 'Who is a good plumber in Austin?', rivals: [HIDDEN, 'Moss Heating'] }, { id: 'q2', text: 'Who is open at night?', rivals: [HIDDEN] }],
      spansByKey: { q1_chatgpt: spans }, statusByKey: { q1_chatgpt: 'SECRET' }, summary: { topRival: HIDDEN }, scoringVersion: 'SECRET', trackerScore: 'SECRET',
    },
    ...over,
  };
}
const hide = (audit, ...names) => ({ ...audit, edits: { ...audit.edits, hiddenRivals: names } });
const reportOf = (audit, more = {}) => view.toPublicReport({ audit, lead: { customerValue: 450, currency: 'USD', email: 'SECRET', notes: 'SECRET' }, page, org: { name: 'Northwind Media' }, brand, publicBrand, pdfAvailable: true, ...more });

describe('the report', () => {
  test('has the fields of the contract and nothing of the server', () => {
    const report = reportOf(auditOf());
    assert.deepEqual(Object.keys(report).sort(), ['booking', 'brand', 'business', 'businessesNamed', 'checkedAt', 'contactEmail', 'currency', 'customerValue', 'engines', 'fixes',
      'headline', 'legalName', 'note', 'offer', 'openQuestions', 'ownSite', 'pdfAvailable', 'privacyUrl', 'proof', 'questions', 'readiness', 'rivals', 'score', 'source', 'sources', 'v', 'videoUrl']);
    assert.ok(!JSON.stringify(report).includes('SECRET'));
    assert.deepEqual(report.rivals[0], { name: HIDDEN, named: 19, percent: 53, ahead: 9, openQuestions: 2 });
    assert.equal(report.rivals.length, 8);
    assert.ok(!report.rivals.some((r) => r.name === 'One Off Drains'), 'only businesses named often enough are listed');
    assert.equal(report.note, 'Hello Dana');
    assert.equal(report.videoUrl, null, 'only https');
    assert.deepEqual(report.booking, { url: 'https://calendly.com/northwind', label: 'Book a call' });
    assert.equal(report.contactEmail, 'team@northwind.test');
    assert.equal(report.fixes[0].help, 'We open your site to AI.');
    assert.equal(report.fixes[1].help, null);
  });

  test('the own site, "more" and the open questions of a rival; an older result has defaults', () => {
    const old = auditOf();
    const first = reportOf(old);
    assert.deepEqual([first.ownSite, first.openQuestions.map((q) => q.more)], [null, [0, 0]]);
    const own = { host: 'smithplumbing.com', answers: 3, kind: 'own', you: 'own_site', pages: [] };
    const withRow = reportOf(auditOf({ result: { ...old.result, sources: [own, ...old.result.sources] } }));
    assert.deepEqual(withRow.ownSite, { host: 'smithplumbing.com', answers: 3 });
    assert.ok(!withRow.sources.some((s) => s.kind === 'own'));
    const now = reportOf(auditOf({ result: {
      ...old.result, ownSite: { host: 'smithplumbing.com', answers: 2, x: 'SECRET' }, openQuestions: [{ ...old.result.openQuestions[0], more: 4 }],
      rivalsAll: old.result.rivalsAll.map((r) => ({ ...r, openQuestions: 7 })),
    } }));
    assert.deepEqual([now.ownSite, now.openQuestions[0].more, now.rivals[0].openQuestions], [{ host: 'smithplumbing.com', answers: 2 }, 4, 7]);
  });

  test('an agency that has set up nothing still has a whole report', () => {
    const report = reportOf(auditOf({ edits: undefined }), { page: null, lead: null, pdfAvailable: undefined });
    assert.equal(report.legalName, 'Northwind Media');
    assert.equal(report.privacyUrl, 'https://northwind.test/privacy');
    assert.equal(report.contactEmail, 'hello@northwind.test');
    assert.deepEqual([report.booking, report.offer, report.note, report.customerValue, report.pdfAvailable], [null, null, null, null, false]);
  });
});

describe('a hidden rival', () => {
  /** Every string of a payload but the answer texts, which are the receipt. */
  const strings = (value) => JSON.stringify(value, (key, v) => (key === 'text' && v === PROOF_TEXT ? undefined : v));
  const gone = (payload, what) => assert.ok(!/radiant/i.test(strings(payload)), `${what}: ${strings(payload).match(/.{60}radiant.{40}/i)}`);

  test('is nowhere in the report, the answers, the preview or the link preview', () => {
    const audit = hide(auditOf(), '  RADIANT plumbing ');
    gone(reportOf(audit), 'report');
    gone(view.toAnswers(audit), 'answers');
    gone(view.toMeta({ audit, page, org: null, brand }), 'meta');
    const run = view.toRunStatus({ audit: { ...audit, revealMode: 'email' }, publicBrand });
    gone(run, 'preview');
    assert.equal(run.preview.topRival.name, 'Moss Heating');
  });

  test('the next one moves up, the counts of the others stay', () => {
    const before = reportOf(auditOf());
    const report = reportOf(hide(auditOf(), HIDDEN));
    assert.deepEqual(report.rivals[0], { name: 'Moss Heating', named: 11, percent: 31, ahead: 5, openQuestions: 1 });
    assert.equal(report.rivals.length, 8);
    assert.equal(report.businessesNamed, before.businessesNamed - 1);
    assert.deepEqual(report.score, before.score);
    assert.deepEqual(report.proof.spans.map((s) => s.name), ['Moss Heating']);
    assert.equal(report.proof.text, PROOF_TEXT, 'the answer is the receipt');
    assert.deepEqual(report.proof.sources.map((s) => s.url), [citations[0].url]);
    assert.deepEqual(report.sources.map((s) => [s.host, s.pages.length]), [['yelp.com', 1]]);
    assert.deepEqual(report.openQuestions, [{ id: 'q1', text: 'Who is a good plumber in Austin?', rivals: ['Moss Heating'], more: 0 }]);
  });

  test('the fixes get new words', () => {
    const { fixes } = reportOf(hide(auditOf(), HIDDEN));
    assert.deepEqual(fixes.map((f) => f.id), ['robots', 'open_q1', 'open_q2']);
    assert.match(fixes[1].saw, /Moss Heating/);
    assert.match(fixes[2].saw, /other businesses/);
  });

  test('all of them hidden: an empty list, not an error', () => {
    const audit = auditOf();
    const report = reportOf(hide(audit, ...audit.result.rivalsAll.map((r) => r.name)));
    assert.deepEqual([report.rivals, report.openQuestions, report.proof.spans], [[], [], []]);
    assert.ok(report.businessesNamed >= 0);
  });
});

describe('all answers', () => {
  test('one row for every cell, also the empty ones', () => {
    const rows = view.toAnswers(auditOf());
    assert.deepEqual(rows.map((r) => [r.engine, r.status, r.text.length > 0]), [['chatgpt', 'not_named', true], ['ai_overview', 'no_ai_answer', false], ['gemini', 'failed', false]]);
    assert.deepEqual(Object.keys(rows[0]).sort(), ['askedAt', 'engine', 'engineLabel', 'question', 'questionId', 'sources', 'spans', 'status', 'text']);
    assert.ok(!JSON.stringify(rows).includes('SECRET'));
    assert.equal(rows[0].sources[0].host, 'yelp.com');
  });
  test('empty after 12 months, when the raw answers are gone', () => {
    assert.deepEqual(view.toAnswers(auditOf({ answers: undefined })), []);
  });
});

describe('the link preview', () => {
  test('names the business and the agency, never a result', () => {
    const meta = view.toMeta({ audit: auditOf(), page, org: { name: 'Northwind Media' }, brand });
    assert.deepEqual(meta, { title: 'AI visibility report for Smith Plumbing', description: 'Prepared by Northwind.', brandName: 'Northwind', faviconUrl: '', primaryColor: '#0F766E' });
    const onPlatform = view.toMeta({ audit: auditOf(), page: null, org: { name: 'Northwind Media' }, brand: { ...brand, isCustom: false, name: 'Platform' } });
    assert.equal(onPlatform.description, 'Prepared by Northwind Media.');
  });
});

describe('the form page', () => {
  const real = config.availableEngines;
  afterEach(() => { config.availableEngines = real; });
  test('the fields of the contract only', () => {
    config.availableEngines = () => config.ENGINES.slice(0, 2);
    const out = view.toPublicPage({ page, org: { name: 'Northwind Media' }, brand, publicBrand });
    assert.deepEqual(Object.keys(out).sort(), ['askName', 'askPhone', 'brand', 'buttonText', 'defaultArea', 'defaultCountryCode', 'defaultService', 'engines', 'headline', 'legalName',
      'minutes', 'privacyUrl', 'questionCount', 'revealMode', 'slug', 'subheadline']);
    assert.ok(!/SECRET|hooks\.test/.test(JSON.stringify(out)));
    assert.deepEqual([out.headline, out.askPhone, out.askName, out.revealMode], [null, false, true, 'page']);
    assert.equal(out.engines.length, 2);
  });
  test('while audits are paused it still says which engines it asks', () => {
    config.availableEngines = () => [];
    assert.equal(view.toPublicPage({ page, brand, publicBrand }).engines.length, config.ENGINES.length);
  });
});

describe('progress', () => {
  const running = (over = {}, progress = {}) => ({
    status: 'running', stage: 'ask', attempts: 1, revealMode: 'page', startedAt: new Date(T0), engines: config.ENGINE_IDS, input: { service: 'plumber', area: null },
    questions: [{ id: 'q1', text: 'Who is good?' }], progress: { done: 0, total: 36, engines: {}, first: null, stageAt: new Date(T0), askFrom: 0, ...progress }, ...over,
  });
  const left = (over, progress, now = T0) => view.secondsLeft(running(over, progress), now);

  test('seconds from the real pace, a usual time before there is one, null when unknown', () => {
    assert.equal(left({}, { done: 12 }, T0 + 30000), 60 + 33, '2.5 s for each of the 24 that are open, then reading and the report');
    assert.equal(left({}, { done: 12, askFrom: 10 }, T0 + 30000), 45 + 33, 'two answers of this try are no pace yet');
    assert.ok(left({ stage: 'site' }) > left({ stage: 'questions' }));
    assert.ok(left({ stage: 'questions' }) > left({ stage: 'ask' }));
    assert.ok(left({ stage: 'ask' }) > left({ stage: 'read' }));
    assert.equal(left({ status: 'queued' }), null);
    assert.equal(left({ attempts: 2, stage: 'read' }), null);
    assert.equal(left({ status: 'done' }), 0);
    assert.ok(left({}, { done: 3 }, T0 + 3600000) <= config.askBudgetMs() / 1000 + 33, 'never more than the time it has');
    assert.ok(Number.isInteger(left({}, { done: 7 }, T0 + 12345)));
    assert.ok(left({ progress: null }) > 0);
  });

  test('waiting: the plan is known before the questions are', () => {
    const real = config.availableEngines;
    config.availableEngines = () => config.ENGINES;
    try {
      const s = view.toRunStatus({ audit: { status: 'queued', stage: 'queued', input: { service: 'plumber' }, progress: null }, publicBrand });
      assert.deepEqual([s.state, s.done, s.total, s.engines.length, s.secondsLeft, s.firstAnswer, s.reportPath], ['queued', 0, 36, 5, null, null, null]);
    } finally { config.availableEngines = real; }
  });

  test('the first answer, with the engine whose name has an underscore', () => {
    const answer = { status: 'ok', text: PROOF_TEXT, from: null, provider: 'SECRET' };
    const s = view.toRunStatus({ audit: running({}, { first: 'q1_ai_overview', done: 1 }), firstAnswer: answer, publicBrand });
    assert.equal(s.firstAnswer.engine, 'ai_overview');
    assert.equal(s.firstAnswer.question, 'Who is good?');
    assert.deepEqual(Object.keys(s.firstAnswer).sort(), ['engine', 'engineLabel', 'question', 'text']);
    assert.equal(view.toRunStatus({ audit: running({}, { first: 'q1_chatgpt' }), firstAnswer: null, publicBrand }).firstAnswer, null);
  });

  test('email mode never has the link, page mode has it only when it works', () => {
    const done = auditOf();
    const token = 'f'.repeat(64);
    const path = (audit) => view.toRunStatus({ audit, publicBrand, reportToken: token });
    assert.equal(path(done).reportPath, `/audit/r/${token}`);
    assert.equal(path(done).preview, null);
    assert.equal(path({ ...done, revokedAt: new Date() }).reportPath, null);
    const mail = path({ ...done, revealMode: 'email' });
    assert.ok(!JSON.stringify(mail).includes(token));
    assert.equal(mail.preview.score.value, 6);
    assert.equal(path({ ...done, revealMode: 'email', revokedAt: new Date() }).preview, null);
    assert.equal(path({ ...done, status: 'failed', result: null, revealMode: 'email' }).preview, null);
  });

  test('a way to go on when it has ended, not before', () => {
    const contacts = view.contactsOf(page, brand);
    assert.deepEqual(contacts, { booking: { url: 'https://calendly.com/northwind', label: 'Book a call' }, contactEmail: 'team@northwind.test' });
    assert.deepEqual(view.contactsOf({ bookingUrl: 'http://plain.test' }, { contactEmail: null }), { booking: null, contactEmail: null });
    const at = (audit) => { const s = view.toRunStatus({ audit, publicBrand, contacts }); return { booking: s.booking, contactEmail: s.contactEmail }; };
    assert.deepEqual(at(auditOf()), contacts);
    assert.deepEqual(at({ ...auditOf(), status: 'failed', result: null }), contacts);
    assert.deepEqual(at(running()), { booking: null, contactEmail: null });
  });
});
