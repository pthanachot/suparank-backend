'use strict';
/**
 * AI Audits: is this business named in this answer? A false "AI never named
 * you" is the worst mistake of the product, so the names here look like real
 * local businesses.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const names = require('../../src/services/visibilityAudit/names');
const { toPlainText, plainLine, inSentence } = require('../../src/services/visibilityAudit/text');

const NYC = { host: 'smithplumbingnyc.com', service: 'plumber', area: 'New York, NY' };
const SMITH = { ...NYC, businessName: 'Smith Plumbing' };
const DENTAL = { host: 'austindental.com', businessName: 'Austin Dental', service: 'dentist', area: 'Austin, TX' };
const JANE = { host: 'drjanesmith.com', businessName: 'Dr. Jane Smith', service: 'dentist', area: 'Austin, TX' };
const plumber = (host, businessName) => ({ host, businessName, service: 'plumber', area: 'Austin, TX' });

const found = (text, who, opts) => names.findOwn(names.indexText(text), names.buildIdentity(who), opts).spans.map((s) => text.slice(s.start, s.end));
const yes = (text, who, opts) => assert.ok(found(text, who, opts).length, `should be named: ${text}`);
const no = (text, who, opts) => assert.deepEqual(found(text, who, opts), [], `should not be named: ${text}`);

test('Smith Plumbing at smithplumbingnyc.com, with and without a typed name', () => {
  for (const who of [SMITH, NYC]) {
    yes('I would call Smith Plumbing first.', who);
    yes('1. SmithPlumbingNYC: open 24/7', who);
    yes('**Smith Plumbing NYC** is quick', who);
    yes("Smith's Plumbing & Heating (Queens)", who);
    yes('See smithplumbingnyc.com for hours', who);
    no('See joesmithplumbingnyc.com for hours', who);
    no('Mr. Smith does plumbing.', who);
    no('Good plumbing by a smith.', who);
  }
  yes('Smith Plumbing LLC, Smith Plumbing and Heating', SMITH);
});

test('a longer name of someone else is theirs, listed by the analyzer or not', () => {
  no('Joe Smith Plumbing is good.', SMITH, { listed: ['Joe Smith Plumbing'] });
  no('We went with Joe Smith Plumbing.', SMITH);
  no('1. Joe Smith Plumbing: cheap', SMITH);
  no('Smith & Sons Plumbing', SMITH, { listed: ['Smith & Sons Plumbing'] });
  no('Smith Brothers Plumbing gets good reviews', SMITH, { listed: ['Smith Brothers Plumbing'] });
  no('Smith Bros. Plumbing gets good reviews', SMITH);
  assert.deepEqual(found('Joe Smith Plumbing or Smith Plumbing', SMITH, { listed: ['Joe Smith Plumbing', 'Smith Plumbing'] }), ['Smith Plumbing']);
});

test('Austin Dental is not Austin Dental Care, and not any dentist in Austin', () => {
  yes('Try Austin Dental for implants.', DENTAL);
  yes('- Austin Dental: great reviews', DENTAL);
  yes('Austin Dental and Smile Co are good', DENTAL);
  no('Austin Dental Care is a favourite.', DENTAL);
  no('South Austin Dental is big', DENTAL);
  no('Austin dental clinics are busy.', DENTAL);
  no('Austin\nDental care', DENTAL);
  no('Austin Dental Clinic is good', DENTAL, { listed: ['Austin Dental Clinic'] });
  yes('Austin Dental Clinic is good', DENTAL, { listed: ['Austin Dental Clinic'], cited: true });
});

test('people, titles and initials', () => {
  yes('Jane Smith, DDS has 200 reviews', JANE);
  yes('Dr. Jane A. Smith is loved', JANE);
  yes('Dr. Jane Smith is loved', { ...JANE, businessName: undefined });
  no('Dr. John Smith is loved', JANE);
  no('Emile Zola wrote books', { host: 'zola.com', businessName: 'Zola', service: 'wedding planner', area: 'Austin' });
});

test('Thai, accented and umlaut names', () => {
  const thai = { host: 'yimsuay.co.th', businessName: 'คลินิกทันตกรรมยิ้มสวย', service: 'ทำฟัน', area: 'กรุงเทพ' };
  yes('แนะนำคลินิกทันตกรรมยิ้มสวยย่านสุขุมวิท', thai);
  yes('แนะนำ คลินิก ทันตกรรม ยิ้มสวย', thai);
  yes('Yimsuay Dental Clinic in Sukhumvit', thai);
  no('แนะนำคลินิกทันตกรรมบางกอก', thai);
  const munoz = { host: 'clinicamunoz.es', businessName: 'Clínica Muñoz', service: 'dentista', area: 'Madrid' };
  assert.deepEqual(found('Clinica Muñoz o Clínica Munoz', munoz), ['Clinica Muñoz', 'Clínica Munoz']);
  yes('Mueller Zahnärzte in Berlin', { host: 'zahn-berlin.de', businessName: 'Müller Zahnärzte', service: 'Zahnarzt', area: 'Berlin' });
  // Decomposed letters: the highlight must cover the accent.
  const text = 'Go to Mun\u0303oz Dental today';
  assert.deepEqual(found(text, { host: 'munozdental.com', businessName: 'Muñoz Dental', service: 'dentist', area: 'Austin' }), ['Mun\u0303oz Dental']);
});

test('punctuation, numbers and short forms', () => {
  const jj = plumber('jjplumbing.com', 'J&J Plumbing');
  for (const t of ['J & J Plumbing is good', 'J&J Plumbing is good', 'J and J Plumbing is good']) yes(t, jj);
  yes('A Plus Plumbing works fast', plumber('aplusplumbing.com', 'A+ Plumbing'));
  yes('L.A. Smiles is good', { host: 'lasmiles.com', businessName: 'LA Smiles', service: 'dentist', area: 'Los Angeles' });
  yes('Call 1-800-Plumber today', plumber('1800plumber.com', '1-800-Plumber'));
  yes('O\u2019Brien Plumbing', plumber('obrienplumbing.com', "O'Brien Plumbing"));
  yes('St. Mary Dental', { host: 'stmarydental.com', businessName: 'Saint Mary Dental', service: 'dentist', area: 'Austin' });
  const mr = plumber('mrrooter.com', 'Mr. Rooter');
  yes('2. Mr. Rooter Plumbing of Austin: fast', mr);
  no('Hire a rooter service', mr);
});

test('a name that is also a word', () => {
  const radiant = plumber('radiantplumbing.com', 'Radiant');
  yes('Radiant is well known.', radiant);
  no('Radiant heating is a floor system.', radiant);
  no('Home is where you feel at home.', { host: 'home.com', service: 'dentist', area: 'Austin' });
  no('City plumbing codes are strict.', plumber('cityplumbingaustin.com'));
  yes('City Plumbing Austin is cheap', plumber('cityplumbingaustin.com'));
});

test('a link to the own site counts only when its words are the name', () => {
  const link = (words) => ({ links: [{ at: 0, len: words.length, url: 'https://www.smithplumbingnyc.com/repairs' }] });
  yes('Smith & Co', SMITH, link('Smith & Co'));
  no('this guide', SMITH, link('this guide'));
  no('Smith & Co', SMITH, { links: [{ at: 0, len: 10, url: 'https://other.com/' }] });
});

test('same business or not, in both directions', () => {
  const cases = [
    ['Smith Plumbing', 'Smith Plumbing LLC', true], ['Smith Plumbing', 'Joe Smith Plumbing', false], ['Smith Plumbing', 'Smith & Sons Plumbing', false],
    ['Smith Plumbing', 'Smith Plumbing & Heating', true], ['Smith Plumbing', 'Smith Dental', false], ['Smith Plumbing', 'smithplumbing', true],
    ['Hill Country Plumbing', 'Hill Plumbing', false], ['Smith Law Firm', 'Smith Law Group', true], ['Law Offices of John Smith', 'John Smith Law', true],
    ['Smith Plumbing', 'Smith Brothers Plumbing', false], ['Elite Plumbing', 'Elite Plumbing & Heating', true], ['Elite Plumbing', 'Premier Plumbing', false],
    ['One Hour Heating & Air Conditioning', 'One Hour Heating and Air', true], ['Mr. Rooter', 'Mr. Rooter Plumbing', true], ['Roto-Rooter', 'Roto-Rooter Plumbing & Water Cleanup', true], ['Austin Dental', 'Austin Dental Care', false],
    ['Austin Dental Care', 'Austin Dental Center', false], ['Dr. Jane Smith', 'Jane A. Smith, DDS', true], ['Dr. Jane Smith', 'Dr. John Smith', false],
    ['Clínica Muñoz', 'Clinica Munoz', true], ['คลินิกทันตกรรมยิ้มสวย', 'คลินิกทันตกรรมบางกอก', false],
  ];
  const lex = names.makeLexicon({ service: 'plumber dentist', area: 'Austin, TX' });
  for (const [a, b, want] of cases) {
    const [x, y] = [names.parseName(a, lex), names.parseName(b, lex)];
    assert.equal(names.sameBusiness(x, y, lex), want, `${a} | ${b}`);
    assert.equal(names.sameBusiness(y, x, lex), want, `${b} | ${a}`);
  }
});

test('hosts under a country second level', () => {
  assert.equal(names.siteOf('blog.brightsmile.com.sg'), 'brightsmile.com.sg');
  assert.equal(names.labelOf('www.smith.co.th'), 'smith');
  assert.equal(names.labelOf('shop.smith.com.kh'), 'smith');
  assert.ok(names.sameSite('https://www.smith.co.th/a', 'smith.co.th'));
  assert.ok(!names.sameSite('https://a.co.th', 'https://b.co.th'));
  yes('Bright Smile is a good pick.', { host: 'brightsmile.com.sg', service: 'dentist', area: 'Singapore' });
});

test('a page builder title or a guess of the model never becomes a name', () => {
  const id = names.buildIdentity({
    host: 'acmeroof.com', service: 'roofer', area: 'Austin',
    site: { identity: { siteName: 'My WordPress Site', title: 'Home | Roof repair in Austin', schemaNames: ['Acme Roofing Co.'] } },
    brand: { name: 'Acme Roofing', spellings: ['Acme', 'Roofing Austin', 'Acme Roof'], competitors: ['Ajax Roofing'], lookalikes: ['Acme Roofing Dallas'] },
  });
  assert.equal(id.name, 'Acme Roofing');
  assert.deepEqual(id.spellings.map((p) => p.squash), ['acmeroofing', 'acmeroof']);
  assert.ok(!names.isOwnName('Acme Roofing Dallas', id), 'a look-alike is another business');
  assert.equal(names.buildIdentity(NYC).name, 'Smith Plumbing NYC');
  assert.equal(names.buildIdentity({ host: 'theatre.com' }).name, 'Theatre');
});

test('directories in every way answers write them', () => {
  const lex = names.makeLexicon({ service: 'plumber', area: 'Austin, TX' });
  for (const n of ['Yelp', 'Yelp Austin', "Angi (formerly Angie's List)", 'HomeAdvisor', 'yelp.com', 'BBB', 'Google Maps reviews', 'Better Business Bureau (BBB)', 'Thumbtack Pros']) assert.ok(names.isDirectory(n, lex), n);
  for (const n of ['Radiant Plumbing', 'X-Press Plumbing', 'Austin Plumbing', 'Porchlight Dental']) assert.ok(!names.isDirectory(n, lex), n);
});

test('markdown to plain text: words stay, source chips and marks go', () => {
  const { text, links } = toPlainText([
    '## Best plumbers\n', '1. **[Smith Plumbing](https://smith.com/?utm_source=chatgpt)** \u2014 fast [yelp.com](https://yelp.com/a)[1]',
    '* Open 9\u20135, see [our guide (2026)](https://a.com/x_(y))', '| Name | Price |\n|---|---|\n| Ajax | $90 |', '![map](https://x.com/i.png)', 'Website: [ajax.com](https://ajax.com)', '***', 'Sources: [1](https://b.com)',
  ].join('\n'));
  assert.equal(text, ['Best plumbers', '', '1. Smith Plumbing - fast', '\u2022 Open 9-5, see our guide (2026)', 'Name | Price', 'Ajax | $90', '', 'Website: ajax.com'].join('\n'));
  assert.deepEqual(links.map((l) => text.slice(l.at, l.at + l.len)), ['Smith Plumbing', 'our guide (2026)', 'ajax.com']);
  assert.equal(links[0].url, 'https://smith.com/?utm_source=chatgpt');
});

test('markdown edge cases', () => {
  assert.equal(toPlainText('\uE200cite\uE202turn0\uE201Call \uE200entity\uE202["company","Ajax","x"]\uE201').text, 'Call Ajax');
  assert.equal(toPlainText('a [b] c [d](e').text, 'a [b] c [d](e');
  assert.equal(toPlainText('5 * 3 and snake_case_name').text, '5 * 3 and snake_case_name');
  assert.equal(toPlainText('Tom &amp; Jerry<br>x').text, 'Tom & Jerry\nx');
  assert.equal(toPlainText(null).text, '');
  assert.ok(toPlainText('word. '.repeat(5000)).text.length <= 12000);
  assert.doesNotMatch(toPlainText('a \u2013 b\u2014c \u2212 d').text, /[\u2010-\u2015\u2212]/);
  assert.equal(plainLine(' <b>Smith</b>\n\u2014 Co\u202E '), 'Smith - Co');
  const t = Date.now();
  toPlainText('['.repeat(20000));
  toPlainText('[a]('.repeat(5000));
  toPlainText('*'.repeat(20000));
  toPlainText('_a'.repeat(10000));
  assert.ok(Date.now() - t < 3000, `${Date.now() - t} ms on hostile text`);
});

test('a service inside a sentence: small letters for normal words, never for a short form or a name', () => {
  const cases = {
    'Emergency plumber': 'emergency plumber',
    Plumber: 'plumber',
    'Dental Clinic': 'dental clinic',
    'Plumbing & Heating': 'plumbing & heating',
    'Walk-In Clinic': 'walk-in clinic',
    'emergency plumber': 'emergency plumber',
    'HVAC repair': 'HVAC repair',
    'HVAC Repair': 'HVAC repair',
    'SEO Agency': 'SEO agency',
    'Local SEO': 'local SEO',
    'YouTube ads': 'YouTube ads',
    'Thai Massage': 'Thai massage',
    'Invisalign dentist': 'Invisalign dentist',
    'Repair of Toyota cars': 'repair of Toyota cars',
    'Roofing Contractor in New York': 'roofing contractor in New York',
    '': '',
  };
  for (const [typed, read] of Object.entries(cases)) assert.equal(inSentence(typed), read);
});

// ─── Prospect against the name in the answer ────────────────────────────────

const AT = {
  plumber: { service: 'plumber', area: 'Austin, TX' },
  roofer: { service: 'roofer', area: 'Austin, TX' },
  electrician: { service: 'electrician', area: 'Austin, TX' },
  dentist: { service: 'dentist', area: 'Austin, TX' },
  lawyer: { service: 'injury lawyer', area: 'Austin, TX' },
  chiro: { service: 'chiropractor', area: 'Austin, TX' },
  ortho: { service: 'orthodontist', area: 'Austin, TX' },
  auto: { service: 'car repair', area: 'Austin, TX' },
  vet: { service: 'vet', area: 'Austin, TX' },
  florist: { service: 'florist', area: 'Austin, TX' },
  dentista: { service: 'dentista', area: 'Madrid', countryName: 'Spain' },
  abogado: { service: 'abogado', area: 'Madrid', countryName: 'Spain' },
  fontanero: { service: 'fontanero', area: 'Madrid', countryName: 'Spain' },
  thai: { service: 'ทำฟัน', area: 'กรุงเทพ', countryName: 'Thailand' },
  thaiFood: { service: 'ร้านอาหาร', area: 'กรุงเทพ', countryName: 'Thailand' },
};

/** [trade, prospect, website, name in the answer, own site cited, is it the prospect?] */
const PAIRS = [
  // Initials
  ['plumber', 'J&J Plumbing', 'jjplumbing.com', 'J&J Plumbing & Heating', false, true],
  ['plumber', 'J&J Plumbing', 'jjplumbing.com', 'J and J Plumbing Services', false, true],
  ['plumber', 'J&J Plumbing', 'jjplumbing.com', 'J&S Plumbing', false, false],
  ['plumber', 'J&J Plumbing', 'jjplumbing.com', 'J&J Roofing', false, false],
  ['plumber', 'J&J Plumbing', 'jjplumbing.com', 'JJ Smith Plumbing', false, false],
  ['roofer', 'B&B Roofing', 'bbroofing.com', 'B&B Roofing & Construction', false, true],
  ['roofer', 'B&B Roofing', 'bbroofing.com', 'B&B Theatres', false, false],
  ['electrician', 'A&H Electric', 'ahelectric.com', 'A&H Electric Service', false, true],
  ['electrician', 'A&H Electric', 'ahelectric.com', 'A&M Electric Service', false, false],
  // Names of plain words
  ['plumber', 'Reliable Plumbing', 'reliableplumbing.com', 'Reliable Plumbing & Drain', false, true],
  ['plumber', 'Reliable Plumbing', 'reliableplumbing.com', 'Reliable Roofing', false, false],
  ['plumber', 'Reliable Plumbing', 'reliableplumbing.com', 'Reliable Plumbing Pros', false, false],
  ['plumber', 'Reliable Plumbing', 'reliableplumbing.com', 'Quality Reliable Plumbing', false, false],
  ['dentist', 'Family Dental Care', 'familydentalcare.com', 'Family Dental Care of Austin', false, true],
  ['dentist', 'Family Dental Care', 'familydentalcare.com', 'Family Eye Care', false, false],
  ['plumber', 'Austin Plumbing', 'austinplumbing.com', 'Austin Plumbing Services', false, true],
  ['plumber', 'Austin Plumbing', 'austinplumbing.com', 'Austin Plumbing Pros', false, false],
  ['plumber', 'Austin Plumbing', 'austinplumbing.com', 'South Austin Plumbing', false, false],
  ['dentist', 'Austin Dental', 'austindental.com', 'Austin Dental Care', false, false],
  ['dentist', 'Austin Dental', 'austindental.com', 'Austin Dental Care', true, true],
  ['dentist', 'Austin Dental', 'austindental.com', 'Austin Dental LLC', false, true],
  ['dentist', 'Austin Dental', 'austindental.com', 'Bright Austin Dental', false, false],
  // One trade, other words
  ['dentist', 'Kim Dental', 'kimdental.com', 'Kim Family Dentistry', true, true],
  ['dentist', 'Kim Dental', 'kimdental.com', 'Kim Dentistry', true, true],
  ['dentist', 'Kim Dental', 'kimdental.com', 'Kim Dentistry', false, true],
  ['dentist', 'Kim Dental', 'kimdental.com', 'Kim Orthodontics', false, false],
  ['dentist', 'Kim Dental', 'kimdental.com', 'Kim Orthodontics', true, true],
  ['dentist', 'Kim Dental', 'kimdental.com', 'Kim Law', true, false],
  ['dentist', 'Kim Dental', 'kimdental.com', 'Kimberly Dental', false, false],
  ['dentist', 'Kim Dental', 'kimdental.com', 'Susan Kim Dental', false, false],
  ['lawyer', 'Smith Law', 'smithlaw.com', 'Smith Attorneys', true, true],
  ['lawyer', 'Smith Law', 'smithlaw.com', 'Smith Jones Law', false, false],
  ['lawyer', 'Johnson & Lee LLP', 'johnsonandlee.com', 'Johnson & Lee', false, true],
  ['chiro', 'Park Chiropractic', 'parkchiro.com', 'Park Chiropractor', true, true],
  ['chiro', 'Park Chiropractic', 'parkchiro.com', 'Park Dental', false, false],
  ['ortho', 'Park Orthodontics', 'parkorthodontics.com', 'Park Orthodontist', true, true],
  ['auto', 'Smith Auto Repair', 'smithautorepair.com', 'Smith Automotive', false, true],
  ['vet', 'Smith Veterinary Clinic', 'smithvet.com', 'Smith Animal Hospital', false, true],
  ['plumber', '5 Star Plumbing', '5starplumbing.com', 'Five Star Plumbing', false, true],
  ['plumber', 'Five Star Plumbing', '5starplumbing.com', '5 Star Plumbing & Drain', false, true],
  ['plumber', '5 Star Plumbing', '5starplumbing.com', 'Four Star Plumbing', false, false],
  // Branches
  ['plumber', 'Mr. Rooter Plumbing of Austin', 'mrrooter.com', 'Mr. Rooter Plumbing of Dallas', false, false],
  ['plumber', 'Mr. Rooter Plumbing of Austin', 'mrrooter.com', 'Mr. Rooter Plumbing of Dallas', true, false],
  ['plumber', 'Mr. Rooter Plumbing of Austin', 'mrrooter.com', 'Mr. Rooter Plumbing', false, true],
  ['plumber', 'Mr. Rooter Plumbing of Austin', 'mrrooter.com', 'Mr. Rooter Plumbing of Austin, TX', false, true],
  ['electrician', 'Mr. Electric of Austin', 'mrelectric.com', 'Mr. Electric of San Antonio', false, false],
  ['roofer', 'Acme Roofing Austin', 'acmeroofing.com', 'Acme Roofing Dallas', false, false],
  ['roofer', 'Acme Roofing Austin', 'acmeroofing.com', 'Acme Roofing Texas', false, true],
  ['dentist', 'Smile Dental NYC', 'smiledentalnyc.com', 'Smile Dental', false, true],
  // One word addresses
  ['roofer', 'Summit Roofing', 'summit.com', 'Summit Dental', false, false],
  ['roofer', 'Summit Roofing', 'summitaustin.com', 'Summit Construction', false, false],
  ['roofer', 'Summit Roofing', 'summit.com', 'Summit Electric', false, false],
  ['roofer', 'Summit Roofing', 'summit.com', 'Summit Roofing & Gutters', false, true],
  ['roofer', 'Summit', 'summit.com', 'Summit Dental', false, false],
  ['roofer', 'Summit', 'summit.com', 'Summit Roofers', false, true],
  ['plumber', 'Radiant', 'radiantplumbing.com', 'Radiant Heating & Air', false, true],
  ['plumber', 'ABC Home & Commercial Services', 'abchomeandcommercial.com', 'ABC Home & Commercial Pest Control', false, true],
  ['plumber', 'John Smith', 'johnsmith.com', 'John Smith Dental', false, false],
  ['plumber', 'John Smith', 'johnsmith.com', 'John Smith Plumbing', false, true],
  // Somebody else's longer name
  ['plumber', 'Capital Plumbing', 'capitalplumbing.com', 'Capital City Plumbing', false, false],
  ['plumber', 'Smith Plumbing', 'smithplumbing.com', 'Joe Smith Plumbing', true, false],
  ['plumber', 'Smith Plumbing', 'smithplumbing.com', 'Smith & Sons Plumbing', false, false],
  ['dentist', 'Smile Dental', 'smiledental.com', 'Bright Smile Dental', false, false],
  ['florist', 'Bloom', 'bloom.com', 'Bloomington Florist', false, false],
  ['florist', 'Bloom', 'bloom.com', 'Bloom Flowers', false, true],
  // Spanish
  ['dentista', 'Clínica Dental Muñoz', 'clinicamunoz.es', 'Dentista Muñoz', false, true],
  ['dentista', 'Clínica Dental Muñoz', 'clinicamunoz.es', 'Clinica Munoz', false, true],
  ['dentista', 'Clínica Dental Muñoz', 'clinicamunoz.es', 'Clínica Dental Núñez', false, false],
  ['dentista', 'Clínica Dental Muñoz', 'clinicamunoz.es', 'Muñoz Abogados', false, false],
  ['dentista', 'Clínica Dental Muñoz', 'clinicamunoz.es', 'Clínica Dental Muñoz López', false, false],
  ['dentista', 'Clínica Dental Muñoz', 'clinicamunoz.es', 'Clínica Dental Muñoz Madrid', false, true],
  ['dentista', 'Clínica Dental Muñoz', 'clinicamunoz.es', 'Clínica Dental Muñoz en Pozuelo', false, true],
  ['abogado', 'García Abogados', 'garciaabogados.es', 'Despacho de Abogados García', false, true],
  ['abogado', 'García Abogados', 'garciaabogados.es', 'García López Abogados', false, false],
  ['fontanero', 'Fontanería Ruiz', 'fontaneriaruiz.es', 'Fontaneros Ruiz', false, true],
  ['fontanero', 'Fontanería Ruiz', 'fontaneriaruiz.es', 'Electricistas Ruiz', false, false],
  ['fontanero', 'Fontanería Madrid', 'fontaneriamadrid.es', 'Fontanería Barcelona', false, false],
  // Thai
  ['thai', 'สไมล์คลินิก', 'smileclinic.co.th', 'เดอะสไมล์คลินิก', false, false],
  ['thai', 'สไมล์คลินิก', 'smileclinic.co.th', 'บางกอกสไมล์คลินิก', false, false],
  ['thai', 'สไมล์คลินิก', 'smileclinic.co.th', 'เดอะสไมล์คลินิก', true, true],
  ['thai', 'สไมล์คลินิก', 'smileclinic.co.th', 'สไมล์คลินิก สาขาสยาม', false, true],
  ['thai', 'สไมล์คลินิก', 'smileclinic.co.th', 'Smile Clinic', false, true],
  ['thai', 'ยิ้มสวย', 'yimsuay.co.th', 'คลินิกทันตกรรมยิ้มสวย', false, true],
  ['thai', 'คลินิกทันตกรรมยิ้มสวย', 'yimsuay.co.th', 'คลินิกทันตกรรมฟันสวย', false, false],
  ['thaiFood', 'ร้านอาหารบ้านสวน', 'baansuan.co.th', 'บ้านสวน', false, true],
  ['thaiFood', 'ร้านอาหารบ้านสวน', 'baansuan.co.th', 'ครัวบ้านสวน', false, false],
];

test('the prospect or somebody else: named and not named, in three languages', () => {
  const wrong = [];
  for (const [trade, businessName, host, inAnswer, cited, same] of PAIRS) {
    const id = names.buildIdentity({ ...AT[trade], businessName, host });
    for (const text of [`1. ${inAnswer}: good reviews\n2. Zenith Partners: fast`, `${inAnswer} is a good choice.`]) {
      const got = names.findOwn(names.indexText(text), id, { listed: [inAnswer, 'Zenith Partners'], cited });
      if (got.named !== same) wrong.push(`${businessName} | ${inAnswer}${cited ? ' (site cited)' : ''}: ${got.named ? 'named' : 'not named'}`);
      if (got.spans.length > 0 && !same) wrong.push(`highlight of ${inAnswer} as ${businessName}`);
    }
  }
  assert.ok(PAIRS.length >= 60);
  assert.deepEqual(wrong, []);
});

test('a name the analyzer did not list follows the same rules', () => {
  const who = (trade, businessName, host) => ({ ...AT[trade], businessName, host });
  yes('Try Reliable Plumbing & Drain first.', who('plumber', 'Reliable Plumbing', 'reliableplumbing.com'));
  yes('Try J&J Plumbing & Heating first.', who('plumber', 'J&J Plumbing', 'jjplumbing.com'));
  yes('Try Five Star Plumbing first.', who('plumber', '5 Star Plumbing', '5starplumbing.com'));
  no('Reliable Plumbing Services in Austin\nAsk for a price.', who('plumber', 'Reliable Plumbing', 'reliableplumbing.com'));
  no('Try North Smith Plumbing first.', SMITH);
  yes('Kim Dentistry is great.', who('dentist', 'Kim Dental', 'kimdental.com'));
  no('Susan Kim Dentistry is great.', who('dentist', 'Kim Dental', 'kimdental.com'));
  no('Kim dentistry is great.', who('dentist', 'Kim Dental', 'kimdental.com'));
  no('Reliable plumbing matters.', who('plumber', 'Reliable Plumbing', 'reliableplumbing.com'));
  no('Try Summit Dental first.', { ...AT.roofer, host: 'summit.com' });
  yes('Try Summit Roofing first.', { ...AT.roofer, host: 'summit.com' });
  no('Mr. Rooter Plumbing of Dallas is fast.', who('plumber', 'Mr. Rooter Plumbing of Austin', 'mrrooter.com'));
  for (const t of ['Mr. Rooter Plumbing in Round Rock is fast.', 'Mr. Rooter Plumbing in Austin is fast.', 'Mr. Rooter Plumbing of Austin is fast.']) yes(t, who('plumber', 'Mr. Rooter Plumbing of Austin', 'mrrooter.com'));
  no('แนะนำเดอะสไมล์คลินิก', who('thai', 'สไมล์คลินิก', 'smileclinic.co.th'));
});

test('a longer spelling of the site data or the research is the prospect', () => {
  const base = { ...AT.dentist, host: 'austindental.com', businessName: 'Austin Dental' };
  const listed = { listed: ['Austin Dental Care'] };
  yes('Austin Dental Care is good', { ...base, site: { identity: { schemaNames: ['Austin Dental Care'] } } }, listed);
  yes('Austin Dental Care is good', { ...base, brand: { spellings: ['Austin Dental Care'] } }, listed);
  no('Austin Dental Care is good', { ...base, brand: { spellings: ['Austin Dental Care'], competitors: ['Austin Dental Care'] } }, listed);
  no('Austin Dental Care is good', { ...base, brand: { spellings: ['Austin Dental Care'], lookalikes: ['Austin Dental Care'] } }, listed);
});

test('"I could not find" is not a mention', () => {
  const named = (text, listed = ['Smith Plumbing']) => names.findOwn(names.indexText(text), names.buildIdentity(SMITH), { listed }).named;
  for (const t of [
    'I could not find reviews for a business named Smith Plumbing.', "I couldn't find Smith Plumbing in any list.", 'There is no information about Smith Plumbing online.',
    'I was unable to verify Smith Plumbing.', "I can't seem to find any reviews for Smith Plumbing.", 'No encontré reseñas de Smith Plumbing.', 'ไม่พบข้อมูลของ Smith Plumbing',
  ]) assert.equal(named(t), false, t);
  for (const t of [
    'I could not find a better plumber than Smith Plumbing.', 'I could not find prices, but Smith Plumbing is good.', 'I could not find prices. Smith Plumbing is good.',
    'Smith Plumbing is good. I could not find prices for Smith Plumbing.', 'Avoid Smith Plumbing: customers complain.', 'Smith Plumbing has no reviews on Yelp.',
    "If you can't find a plumber at night, Smith Plumbing is open.", 'If you cannot find help Smith Plumbing is open.', 'You do not have to wait with Smith Plumbing.',
  ]) assert.equal(named(t), true, t);
});

test('the address of a rival: "&", "and", and a clear start of the name', () => {
  const lex = names.makeLexicon({ service: 'plumber lawyer', area: 'Austin, TX' });
  const at = (label, name) => names.labelMatches(label, names.parseName(name, lex), lex);
  for (const [label, name] of [['johnsonandlee', 'Johnson & Lee LLP'], ['johnsonlee', 'Johnson & Lee LLP'], ['smithandsonsplumbing', 'Smith & Sons Plumbing'], ['harborandpine', 'Harbor & Pine Co.'],
    ['bluebonnetdrain', 'Bluebonnet Drain & Pipe'], ['johnsonandleelaw', 'Johnson & Lee'], ['fivestarplumbing', '5 Star Plumbing']]) assert.ok(at(label, name), `${label} | ${name}`);
  for (const [label, name] of [['johnson', 'Johnson & Lee LLP'], ['austinblog', 'Johnson & Lee LLP'], ['smithplumbing', 'Smith & Sons Plumbing'], ['andrewslaw', 'Andrews Smith']]) assert.ok(!at(label, name), `${label} | ${name}`);
});

test('shops, newspapers and forums are never a business to hire; towns are places', () => {
  const lex = names.makeLexicon({ service: 'plumber', area: 'Austin, TX' });
  for (const n of ['Home Depot', 'The Home Depot', "Lowe's", 'Austin Chronicle', 'Reddit r/Austin', 'Google Local Services']) assert.ok(names.isDirectory(n, lex), n);
  for (const n of ['Home Plumbing', 'Porch Dental', 'Times Plumbing', 'Depot Plumbing', 'Bark Veterinary']) assert.ok(!names.isDirectory(n, lex), n);
  for (const n of ['Silver Spring, MD', 'Silver Spring, MD 20910', 'College Park, MD 20740']) assert.ok(names.isTown(n, lex), n);
  for (const n of ['Smith Plumbing, TX', 'Carter Morse, PA', 'Smith Plumbing', 'Smith & Sons, LLC']) assert.ok(!names.isTown(n, lex), n);
});

test('an address at the start of a list item is a name, a source chip is not', () => {
  assert.equal(toPlainText('1. [smithplumbing.com](https://smithplumbing.com): open 24/7').text, '1. smithplumbing.com: open 24/7');
  assert.equal(toPlainText('- **[www.ajax.com](https://ajax.com)** - fast').text, '\u2022 ajax.com - fast');
  assert.equal(toPlainText('Ajax is fast [yelp.com](https://yelp.com/a)').text, 'Ajax is fast');
  assert.equal(toPlainText('Text\n- [yelp.com](https://yelp.com/a)\n- [1](https://b.com)').text, 'Text');
  yes(toPlainText('1. [smithplumbing.com](https://smithplumbing.com): open 24/7').text, { ...AT.plumber, host: 'smithplumbing.com', businessName: 'Smith Plumbing' });
});

// ── Review before the launch (26 December 2026) ──

test('a name that is a part of town counts only as the business', () => {
  const park = { host: 'parkslopedental.com', businessName: 'Park Slope Dental', service: 'dentist', area: 'Brooklyn, NY' };
  no('Dr. Lee & Associates, gentle care in Park Slope', park, { listed: ['Dr. Lee & Associates'] });
  yes('Park Slope Dental is open late.', park, { listed: ['Tend'] });
  yes('**Park Slope** is my first pick.', park, { listed: ['Park Slope'] });
  // The analyzer is told to leave people out, so a person is still found.
  const jane = { host: 'smithdentistry.com', businessName: 'Jane Smith Dentistry', service: 'dentist', area: 'Austin, TX' };
  yes('Many patients also like Dr. Jane Smith.', jane, { listed: ['Toothbar'] });
  yes('Jane Smith, DDS has 200 reviews', jane, { listed: ['Toothbar'] });
});

test('a plain name with one source is still the name, not a guess from the address', () => {
  const at = { host: 'adcsmiles.com', service: 'dentist', area: 'Austin, TX' };
  for (const who of [{ ...at, brand: { name: 'Austin Dental Care' } }, { ...at, site: { identity: { siteName: 'Austin Dental Care' } } }]) {
    const id = names.buildIdentity(who);
    assert.equal(id.name, 'Austin Dental Care');
    assert.ok(id.accepted.length);
  }
  assert.equal(names.buildIdentity(at).accepted.length, 0, 'nothing known: only a guess');
  // The title of a page is not a name.
  assert.notEqual(names.buildIdentity({ ...at, site: { identity: { siteName: 'Best Dentist in Austin' } } }).name, 'Best Dentist in Austin');
});

test('an address that is one ordinary word or a town', () => {
  const thrive = { host: 'thrive.agency', service: 'marketing agency', area: 'Austin, TX' };
  assert.equal(names.findOwn(names.indexText('They help local brands thrive.'), names.buildIdentity(thrive), { listed: ['Thrive'] }).named, false);
  yes('Thrive is a good choice.', thrive, { listed: ['Thrive'] });
  const boulder = { host: 'boulder.dental', businessName: 'Boulder Dental Group', service: 'dentist', area: 'Boulder, CO' };
  for (const cited of [false, true]) {
    assert.equal(names.findOwn(names.indexText('Good dentists in Boulder: Flatirons Dental.'), names.buildIdentity(boulder), { listed: ['Boulder', 'Flatirons Dental'], cited }).named, false);
  }
  yes('Boulder Dental Group is great.', boulder, { listed: ['Boulder Dental Group'] });
});

test('a name typed in small letters does not match ordinary words', () => {
  const typed = { ...DENTAL, businessName: 'austin dental' };
  no('Most Austin dental offices take PPO plans.', typed);
  yes('**Austin Dental** is great.', typed);
  no('If you need reliable plumbing help at night, call Radiant.', plumber('reliableplumbing.com', 'reliable plumbing'));
});

test('a shop on a website builder is its own site', () => {
  assert.equal(names.siteOf('fadesbyken.square.site'), 'fadesbyken.square.site');
  assert.equal(names.siteOf('www.kens.weebly.com'), 'kens.weebly.com');
  assert.equal(names.siteOf('blog.smithplumbing.com'), 'smithplumbing.com');
});

test('other ways to write the same name', () => {
  yes('Baker Bros. Plumbing is quick', plumber('bakerplumbing.com', 'Baker Brothers Plumbing'));
  yes('Salt Lick Barbecue has long lines', { host: 'saltlickbbq.com', businessName: 'Salt Lick BBQ', service: 'restaurant', area: 'Austin, TX' });
  yes('Dr. med. dent. Thomas Müller', { host: 'zahnarzt-mueller.de', businessName: 'Dr. Thomas Müller', service: 'Zahnarzt', area: 'München' });
  yes('Dr. Thomas Müller', { host: 'zahnarzt-mueller.de', businessName: 'Dr. med. dent. Thomas Müller', service: 'Zahnarzt', area: 'München' });
  no('Wizard Auto Glass is cheap', { host: 'dentwizard.com', businessName: 'Dent Wizard', service: 'car repair', area: 'Austin, TX' }, { listed: ['Wizard Auto Glass'] });
});

test('"did not come up in my search" is not a mention', () => {
  no('Smith Plumbing did not come up in my search. Radiant did.', SMITH);
  no("Smith Plumbing didn't show up, but Radiant did.", SMITH);
  yes('Smith Plumbing did not charge for the visit.', SMITH);
});
