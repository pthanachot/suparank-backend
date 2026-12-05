/**
 * Keyword Research bug report (Nov 24 2026) — the pure-logic half of the
 * regression pins: no DB, vendors mocked at global fetch. Runs in CI
 * (`npm test`). The DB-backed half is kr-report-fixes.test.js.
 *
 *   KR-02  Taiwan / Hong Kong / Turkey searches always failed
 *   KR-07  missing difficulty reported as 0 ("0 Easy")
 *   KR-09  no-data searches spent a lookup (predicate)
 *   KR-17  inner whitespace not normalised (predicate)
 *   KR-36  monthly volumes carried no dates
 *   KR-41  tier-info answered a repeated orgId with 500
 *   KR-50  missing intent reported as "informational"
 *   KR-52  depth never sent, so every search returned ~8 rows
 *
 * Run: node --test tests/keywords/kr-report-unit.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

process.env.DATAFORSEO_LOGIN = 'test-login';
process.env.DATAFORSEO_PASSWORD = 'test-password';
process.env.SERPER_API_KEY = 'test-serper-key';

const vendorMock = require('../aiTracker/helpers/vendorMock');
const fx = require('./helpers/fixtures');
const LABS = require('./fixtures/labsLocations.json').locations;

const keywordService = require('../../src/services/keywordService');
const keywordController = require('../../src/controllers/keywordController');
const tierController = require('../../src/controllers/tierController');
const { COUNTRY_LOCALES } = require('../../src/config/locales');
const smoke = require(path.join(__dirname, '../../scripts/smokeVendors.js'));

const { normalizeKeyword, hasNoData } = keywordController.__test;

/** A related_keywords reply built from raw keyword_data objects. */
function dfsReply(items, seed = null) {
  return vendorMock.jsonReply({
    status_code: 20000,
    tasks: [{
      status_code: 20000,
      result: [{ ...(seed ? { seed_keyword_data: seed } : {}), items: items.map((kd) => ({ keyword_data: kd })) }],
    }],
  });
}

function lastDfsBody() {
  const call = [...vendorMock.calls].reverse().find((c) => c.vendor === 'dataforseo');
  return call ? JSON.parse(call.body)[0] : null;
}

before(() => vendorMock.install());
after(() => vendorMock.uninstall());
beforeEach(() => vendorMock.script({}));

// ─── KR-02 ────────────────────────────────────────────────────────────────────

describe('KR-02 — every offered country sends a location + language DataForSEO Labs publishes', () => {
  it('each supported country maps to a published (location_code, language_code) pair', () => {
    const bad = [];
    for (const name of keywordService.SUPPORTED_COUNTRIES) {
      const cfg = keywordService.resolveCountry(name);
      const { location_code: code, language_code: lang } = keywordService.labsLocale(cfg);
      const pub = LABS[code];
      if (!pub) bad.push(`${name}: location ${code} not published`);
      else if (!pub.languages.includes(lang)) bad.push(`${name}: "${lang}" not in [${pub.languages.join(', ')}]`);
    }
    assert.deepEqual(bad, []);
  });

  it('has teeth: the pre-fix pairs (content language) fail for exactly Taiwan, Hong Kong and Norway', () => {
    const failing = keywordService.SUPPORTED_COUNTRIES.filter((name) => {
      const cfg = keywordService.resolveCountry(name);
      return !LABS[cfg.locationCode].languages.includes(cfg.languageCode);
    });
    assert.deepEqual(failing.sort(), ['Hong Kong', 'Norway', 'Taiwan']);
  });

  it('Turkey is sent by code: the vendor name ("Turkiye") differs from ours', () => {
    assert.equal(LABS[2792].location_name, 'Turkiye');
    assert.equal(keywordService.resolveCountry('Turkey').locationName, 'Turkey', 'shared locale table untouched');
    assert.deepEqual(keywordService.labsLocale(keywordService.resolveCountry('Turkey')), { location_code: 2792, language_code: 'tr' });
  });

  for (const [country, code, lang] of [['Taiwan', 2158, 'zh-TW'], ['Hong Kong', 2344, 'zh-TW'], ['Turkey', 2792, 'tr'], ['Norway', 2578, 'nb'], ['United States', 2840, 'en']]) {
    it(`the live request for ${country} carries location_code ${code} + "${lang}"`, async () => {
      vendorMock.script({ dataforseo: [vendorMock.jsonReply(fx.dfsOk(1))] });
      await keywordService.fetchRelatedKeywords('running shoes', country);
      const body = lastDfsBody();
      assert.equal(body.location_code, code);
      assert.equal(body.language_code, lang);
      assert.equal(body.location_name, undefined, 'names drift from the vendor list; codes do not');
    });
  }

  it('the content-analysis locale is unchanged (zh / no stay the content languages)', () => {
    assert.equal(COUNTRY_LOCALES.TW.languageCode, 'zh');
    assert.equal(COUNTRY_LOCALES.NO.languageCode, 'no');
  });

  it('the live smoke probe now checks languages, and passes on the published list', () => {
    const probe = smoke.PROBES.find((p) => p.id === 'dataforseo-location-codes');
    const published = new Map(Object.entries(LABS).map(([code, v]) => [Number(code), {
      name: v.location_name, iso: v.country_iso_code, languages: new Set(v.languages),
    }]));
    assert.equal(probe.verify({ published, ours: COUNTRY_LOCALES }), null, 'China is skipped as known-unsupported');

    // A location whose only published language is one we don't send is flagged.
    const onlyEnglish = new Map(published);
    onlyEnglish.set(2344, { ...published.get(2344), languages: new Set(['en']) });
    assert.match(probe.verify({ published: onlyEnglish, ours: { HK: COUNTRY_LOCALES.HK } }), /unsupported language_code/);

    // ISO mismatch is still the wrong-country signal (F9).
    const wrong = new Map([[2792, { name: 'Turkiye', iso: 'GR', languages: new Set(['tr']) }]]);
    assert.match(probe.verify({ published: wrong, ours: { TR: COUNTRY_LOCALES.TR } }), /WRONG COUNTRY/);
  });

  it('the dataforseo probe accepts null difficulty on some rows but flags it on all', () => {
    const probe = smoke.PROBES.find((p) => p.id === 'dataforseo');
    const row = (kd) => ({ keyword: 'a', searchVolume: 100, keywordDifficulty: kd, cpc: 1, monthlySearches: [] });
    assert.equal(probe.verify({ related: [row(null), row(40)] }), null);
    assert.match(probe.verify({ related: [row(null), row(null)] }), /difficulty/);
  });
});

// ─── KR-52 ────────────────────────────────────────────────────────────────────

describe('KR-52 — related_keywords is asked for depth 2', () => {
  it('sends depth 2 alongside the existing limit', async () => {
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(fx.dfsOk(1))] });
    await keywordService.fetchRelatedKeywords('seo checklist', 'United States');
    const body = lastDfsBody();
    assert.equal(body.depth, 2);
    assert.equal(body.limit, 100);
  });

  it('a keyword reached from two branches is returned (and so billed) once', async () => {
    vendorMock.script({
      dataforseo: [dfsReply([
        { keyword: 'on-page seo checklist' },
        { keyword: 'off-page seo checklist' },
        { keyword: 'On-Page SEO Checklist' }, // same keyword, another branch
      ])],
    });
    const { related } = await keywordService.fetchRelatedKeywords('seo checklist', 'United States');
    assert.deepEqual(related.map((r) => r.keyword), ['on-page seo checklist', 'off-page seo checklist']);
  });
});

// ─── KR-07 / KR-50 / KR-36 ────────────────────────────────────────────────────

describe('KR-07 / KR-50 / KR-36 — the mapper keeps "unknown" distinct from a real value', () => {
  it('missing difficulty → null; a vendor 0 is null too (KR trust fix, decision 1)', async () => {
    vendorMock.script({
      dataforseo: [dfsReply([
        { keyword: 'no kd', keyword_info: { search_volume: 30400000 }, keyword_properties: {} },
        { keyword: 'kd zero', keyword_info: { search_volume: 10 }, keyword_properties: { keyword_difficulty: 0 } },
        { keyword: 'kd null', keyword_info: { search_volume: 10 }, keyword_properties: { keyword_difficulty: null } },
      ])],
    });
    const { related } = await keywordService.fetchRelatedKeywords('ラーメン', 'Japan');
    const by = Object.fromEntries(related.map((r) => [r.keyword, r]));
    assert.equal(by['no kd'].keywordDifficulty, null);
    assert.equal(by['kd null'].keywordDifficulty, null);
    assert.equal(by['kd zero'].keywordDifficulty, null, 'the vendor sends 0 when it has no estimate');
  });

  it('missing intent → null; a real intent is lowercased', async () => {
    vendorMock.script({
      dataforseo: [dfsReply([
        { keyword: 'no intent' },
        { keyword: 'has intent', search_intent_info: { main_intent: 'Commercial' } },
      ])],
    });
    const { related } = await keywordService.fetchRelatedKeywords('x', 'United States');
    const by = Object.fromEntries(related.map((r) => [r.keyword, r]));
    assert.equal(by['no intent'].searchIntent, null);
    assert.equal(by['has intent'].searchIntent, 'commercial');
  });

  it('monthlyPeriods are YYYY-MM, chronological, and aligned with monthlySearches', async () => {
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(fx.dfsOk(1))] }); // fixture months are shuffled
    const { related } = await keywordService.fetchRelatedKeywords('x', 'United States');
    assert.deepEqual(related[0].monthlySearches, [900, 1100, 1400]);
    assert.deepEqual(related[0].monthlyPeriods, ['2026-01', '2026-02', '2026-03']);
  });

  it('a month without a usable year/month drops ALL period labels (never misaligned)', async () => {
    vendorMock.script({
      dataforseo: [dfsReply([{
        keyword: 'gap',
        keyword_info: { monthly_searches: [{ year: 2026, month: 1, search_volume: 1 }, { search_volume: 2 }] },
      }])],
    });
    const { related } = await keywordService.fetchRelatedKeywords('x', 'United States');
    assert.equal(related[0].monthlySearches.length, 2);
    assert.deepEqual(related[0].monthlyPeriods, []);
  });
});

// ─── KR-17 / KR-09 predicates ─────────────────────────────────────────────────

describe('KR-17 / KR-09 — controller predicates', () => {
  it('normalizeKeyword trims, collapses inner whitespace runs and lowercases', () => {
    assert.equal(normalizeKeyword('  SEO     Tools \t\n'), 'seo tools');
    assert.equal(normalizeKeyword('seo\ttools'), 'seo tools');
    assert.equal(normalizeKeyword('ラーメン'), 'ラーメン');
  });

  it('hasNoData: no seed AND no related rows', () => {
    assert.equal(hasNoData(null, []), true);
    assert.equal(hasNoData(null, undefined), true);
    assert.equal(hasNoData({ keyword: 's' }, []), false, 'seed-only is still data');
    assert.equal(hasNoData(null, [{ keyword: 'r' }]), false);
  });
});

// ─── KR-41 ────────────────────────────────────────────────────────────────────

describe('KR-41 — tier-info answers a malformed orgId with 400, not 500', () => {
  const makeRes = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });

  it('a repeated ?orgId (array) → 400 before any query', async () => {
    const r = makeRes();
    await tierController.getTierInfo({ user: { userId: 'u1' }, query: { orgId: ['a', 'b'] } }, r);
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.error, 'Invalid orgId');
  });
});
