'use strict';

/**
 * AI Audits: is this business named in this answer? (aud/SPEC.md D3, D4)
 *
 * A false "AI never named you" is the worst mistake the product can make, and
 * a prospect can disprove it in a minute. A false "named" is the second worst.
 * The AI Tracker's matcher (isSameBrand) is made for software brands: for it
 * "Austin Dental" and "Austin Dental Care" are one brand. Local businesses
 * need more care, so the audit reads every answer with the rules below. The
 * prospect and the rivals are read with the SAME rules.
 *
 *  1. Words, not letters. A name is a list of words without case, accents,
 *     "&", "the", titles (Dr.) and legal endings (LLC, DDS).
 *  2. Some words tell businesses apart (Smith, Radiant), some do not: trade
 *     words, the service, the area, filler ("Austin", "Dental", "Care"). A
 *     name with a telling word may be written longer ("Smith Plumbing &
 *     Heating NYC"). Joined initials tell too ("J&J Plumbing"). A name
 *     without a telling word must be written almost exactly (samePlain).
 *     Words of one trade are one word ("Kim Dental", "Kim Dentistry").
 *  3. A place in the text that is part of a LONGER name of someone else
 *     ("Joe Smith Plumbing") is theirs. The analyzer's list says which longer
 *     names are in an answer.
 *
 * Pure, no I/O. Offsets are UTF-16, into the text that was given.
 */

const { domainToUnicode } = require('node:url');
const { registrableDomain } = require('../sitemapCrawlerService');
const config = require('./config');
const { plainLine } = require('./text');

// ─── Words that never tell two businesses apart ─────────────────────────────

const words = (s) => s.trim().split(/\s+/);

const FILLER = new Set(words(`
  a an and at for in of on the to by with near our your my we us you
  best top great good better expert experts professional professionals pro pros affordable cheap trusted reliable certified licensed local
  24 7 247 365 hour hours emergency same day fast quick mobile online usa us america city metro downtown uptown midtown
  north south east west central northern southern eastern western county valley area region regional street avenue road village town community neighborhood
  service services company companies co group groups team center centre centers clinic clinics office offices practice studio studios shop shops store stores house place agency agencies firm firms associates associate partners partnership solutions specialists specialist consultants consultant consulting contractor contractors contracting management systems network institute academy school enterprises industries works family families
  plumbing plumber plumbers heating cooling air conditioning ac hvac drain drains sewer rooter septic water heater electric electrical electrician electricians roofing roofer roofers roof construction builder builders building remodeling renovation renovations restoration repair repairs maintenance installation handyman painting painter painters flooring carpet tile tiles landscaping landscape lawn garden gardening tree pool pools pest control cleaning cleaner cleaners maid janitorial moving movers storage locksmith garage door doors window windows glass gutter gutters fence fencing concrete solar energy security kitchen bath cabinets home homes interior interiors design designs
  dental dentist dentists dentistry orthodontics orthodontist orthodontists implant implants endodontics periodontics oral surgery surgeon surgeons surgical medical medicine doctor doctors physician physicians health healthcare care wellness therapy therapist therapists physical physiotherapy physio chiropractic chiropractor chiropractors dermatology skin aesthetics aesthetic cosmetic eye vision optometry optical pediatric pediatrics pharmacy hospital hospitals urgent psychiatry psychology counseling counselling acupuncture massage spa spas salon salons hair nail nails beauty barber barbershop barbers tattoo fitness gym yoga pilates
  veterinary vet vets veterinarian animal animals pet pets grooming
  law legal lawyer lawyers attorney attorneys solicitors solicitor injury accident criminal divorce immigration defense advocates notary accounting accountant accountants bookkeeping tax taxes cpa cpas financial finance insurance mortgage loans loan bank banking wealth advisors advisor advisory
  real estate realty realtor realtors realtors property properties apartments rental rentals
  auto automotive car cars truck motor motors tire tires collision body mechanic mechanics towing transmission detailing dealership
  restaurant restaurants cafe coffee bar grill kitchen pizza pizzeria bakery catering bistro diner food sushi thai italian mexican chinese indian japanese french greek korean vietnamese
  hotel hotels inn suites resort travel tours tour event events wedding weddings venue photography photographer photographers photo video florist flowers
  marketing digital seo advertising web website websites software tech technology technologies it computer computers media creative branding print printing data support development developers
  learning education tutoring preschool daycare childcare child children kids senior seniors nursing funeral church
  servicio servicios clinica consultorio dentista dental abogado abogados fontaneria fontanero plomero plomeria electricista despacho centro grupo taller restaurante peluqueria inmobiliaria
  praxis zahnarzt zahnarztpraxis kanzlei rechtsanwalt rechtsanwalte klinik sanitar heizung elektro friseur restaurante hotel gmbh
  cabinet dentaire dentiste avocat avocats plombier plomberie electricien salon coiffure clinique
  studio dentistico dentista avvocato idraulico elettricista
  cerrajero cerrajeria veterinaria veterinario odontologia odontologica odontologo ortodoncia fisioterapia asesoria gestoria reformas estetica
  de del en y
  dermatologist dermatologists optometrist optometrists veterinarians remodelers remodeler landscapers landscaper pediatrician pediatricians
`));

/** Words of one trade, in all the ways a business or an AI writes them. The first word names the family. */
const FAMILIES = [
  'dental dentist dentists dentistry dentista dentistas dentistico dentaire dentiste zahnarzt zahnarzte zahnarztpraxis odontologia odontologica odontologo',
  'orthodontics orthodontist orthodontists ortodoncia',
  'law legal lawyer lawyers attorney attorneys solicitor solicitors advocates abogado abogados avocat avocats avvocato kanzlei rechtsanwalt rechtsanwalte',
  'chiropractic chiropractor chiropractors',
  'plumbing plumber plumbers drain drains sewer rooter fontaneria fontanero plomero plomeria plombier plomberie idraulico sanitar',
  'hvac heating cooling air conditioning ac heizung',
  'roofing roofer roofers roof',
  'electric electrical electrician electricians electricista electricien elettricista elektro',
  'auto automotive car cars mechanic mechanics',
  'veterinary veterinarian veterinarians vet vets animal animals veterinaria veterinario',
  'dermatology dermatologist dermatologists skin',
  'optometry optometrist optometrists optical eye vision',
  'construction builder builders building',
  'remodeling remodeler remodelers renovation renovations',
  'cleaning cleaner cleaners maid janitorial',
  'landscaping landscape landscaper landscapers lawn garden gardening',
  'painting painter painters',
  'flooring floors carpet tile tiles',
  'moving movers',
  'pest',
  'locksmith cerrajero cerrajeria',
  'accounting accountant accountants bookkeeping cpa cpas tax taxes asesoria gestoria',
  'realestate realty realtor realtors real estate inmobiliaria',
  'physio physiotherapy physical therapy therapist therapists fisioterapia',
  'pediatrics pediatric pediatrician pediatricians',
  'hair salon salons coiffure friseur peluqueria barber barbers barbershop',
  'photography photographer photographers photo',
  'restaurant restaurants restaurante cafe coffee bistro diner pizza pizzeria grill',
  'hotel hotels inn resort',
  'fitness gym yoga pilates',
  'insurance', 'solar', 'towing', 'pharmacy', 'massage spa spas', 'florist flowers', 'bakery', 'locksmiths', 'storage', 'security',
  'pool pools', 'fence fencing', 'concrete', 'window windows glass', 'gutter gutters', 'garage', 'mortgage loan loans', 'nail nails', 'tattoo',
  'marketing seo advertising', 'software', 'daycare childcare preschool', 'funeral', 'tutoring', 'travel tour tours', 'wedding weddings', 'handyman',
].map((f) => words(f));
const FAMILY = new Map(FAMILIES.flatMap((f) => f.map((w) => [w, f[0]])));
const familyOf = (w) => FAMILY.get(w) || FAMILY.get(w.replace(/s$/, '')) || '';
/** How a business writes its trade in its name, to look for in an answer the analyzer did not read. */
const FORMS = { dental: ['dental', 'dentistry'], orthodontics: ['orthodontics', 'orthodontist'], chiropractic: ['chiropractic', 'chiropractor'], law: ['law', 'attorneys'], auto: ['auto', 'automotive'], veterinary: ['veterinary', 'vet'] };
/** Trades one business often has together. Only used next to its own website. */
const NEAR = [['dental', 'orthodontics'], ['plumbing', 'hvac'], ['auto', 'towing'], ['landscaping', 'pest'], ['construction', 'remodeling']];
const nearFamilies = (a, b) => a === b || NEAR.some((n) => n.includes(a) && n.includes(b));

/** Plain words an owner picks as a name ("Reliable Plumbing"), unlike a place ("Austin Plumbing"). */
const CHOSEN = new Set(words('best top great good better expert experts professional professionals pro pros affordable cheap trusted reliable certified fast quick family families'));
/** A place word before the trade makes another name: "Capital City Plumbing" is not "Capital Plumbing". */
const PLACE_WORDS = new Set(words('city metro downtown uptown midtown north south east west central northern southern eastern western county valley village town'));
/** What a company adds to its name without becoming another one. */
const COMPANY_WORDS = new Set(words('service services co company of the and'));
/** Big cities: a name that ends in another one is another branch. */
const CITIES = new Set(words('dallas houston austin chicago phoenix philadelphia denver seattle boston atlanta miami tampa orlando nashville memphis portland sacramento detroit cleveland columbus cincinnati indianapolis milwaukee minneapolis charlotte raleigh baltimore pittsburgh tucson albuquerque omaha tulsa jacksonville louisville london manchester birmingham leeds glasgow liverpool bristol toronto vancouver montreal calgary ottawa sydney melbourne brisbane perth adelaide madrid barcelona valencia sevilla malaga bilbao zaragoza berlin hamburg munich paris lyon bangkok pattaya phuket'));
/** Words between a name and its place ("Mr. Rooter of Dallas"). */
const PLACE_LINKS = new Set(words('of in de en at'));

const LEGAL = new Set(words('inc incorporated llc ltd limited corp corporation pllc pc plc llp lp pa gmbh ug kg srl sarl sas bv nv oy ab aps pty pte sdn bhd kk ltda sl'));
/** Endings that are dropped only when two words are left ("Smith & Co" keeps "Co"). */
const SOFT_LEGAL = new Set(words('co company'));
const CREDENTIALS = new Set(words('dds dmd md do od dc dpm dvm esq jd cpa phd psyd lcsw lmft lpc rn np dpt lmt facs faafp mba'));
const TITLES = new Set(words('dr doctor prof professor mr mrs ms attorney drs'));
/** Small words that stay lower case inside a name ("Church of Austin"). */
const SMALL = new Set(words('of the and for at in on by de la le les el los las del da do di du des van von der den y e et und a to'));
/** A capital word before a name that is not part of it ("Try Austin Dental", "Locals like Smith Plumbing"). */
const LEADS = new Set(words(`
  at visit try the call contact consider with and or for both like choose see why about is does if when while from by book check another also include includes including your our
  hire pick recommend use ask email phone ring message schedule request compare start go get look search find i we they you he she it locals many some most other others meanwhile however overall finally
  first second third fourth fifth lastly additionally similarly yes no not only then next reviews customers clients patients homeowners people owner founded website name business provider option options company
  tip note example pros cons rating rated between unlike before after since once than as such through against instead maybe perhaps still even just what who which where how
`));
/** What follows a one word name when the word IS the name ("Zola offers..."). */
const NAME_VERBS = new Set(words('is are was has have had offers offer provides provide specializes specialises can will also and or in at for by serves gives does stands gets with near handles covers focuses'));

const CANON = { saint: 'st', mount: 'mt', fort: 'ft', centre: 'center', bros: 'brothers', bbq: 'barbecue', barbeque: 'barbecue' };
const canon = (f) => CANON[f] || f;
/** "5 Star Plumbing" is also written "Five Star Plumbing". */
const NUMBERS = { two: '2', three: '3', four: '4', five: '5', six: '6', eight: '8', nine: '9', ten: '10' };
const DIGITS = Object.fromEntries(Object.entries(NUMBERS).map(([w, d]) => [d, w]));
const otherNumber = (f) => NUMBERS[f] || DIGITS[f] || '';

const US_STATES = 'al alabama ak alaska az arizona ar arkansas ca california co colorado ct connecticut de delaware fl florida ga georgia hi hawaii id idaho il illinois in indiana ia iowa ks kansas ky kentucky la louisiana me maine md maryland ma massachusetts mi michigan mn minnesota ms mississippi mo missouri mt montana ne nebraska nv nevada nh new-hampshire nj new-jersey nm new-mexico ny new-york nc north-carolina nd north-dakota oh ohio ok oklahoma or oregon pa pennsylvania ri rhode-island sc south-carolina sd south-dakota tn tennessee tx texas ut utah vt vermont va virginia wa washington wv west-virginia wi wisconsin wy wyoming dc columbia'
  .split(' ');
const STATE_PAIRS = new Map();
for (let i = 0; i < US_STATES.length; i += 2) STATE_PAIRS.set(US_STATES[i], US_STATES[i + 1].split('-'));

// ─── Characters ─────────────────────────────────────────────────────────────

/** Scripts where a name is not set apart by spaces, or takes endings: matched as letters. */
const LETTER_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Hebrew}]/u;
const TRANSLIT = { '\u00df': 'ss', '\u00e6': 'ae', '\u0153': 'oe', '\u00f8': 'o', '\u0142': 'l', '\u0111': 'd', '\u00f0': 'd', '\u00fe': 'th', '\u0131': 'i' };
const charMemo = new Map();

/** One character: { f: folded letters, kind: 'w' word | 's' letter script | 'm' mark | '', up }. */
function charOf(ch) {
  let c = charMemo.get(ch);
  if (c) return c;
  const low = ch.toLowerCase();
  const f = TRANSLIT[low] || ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let kind = '';
  if (/\p{M}/u.test(ch)) kind = 'm';
  else if (LETTER_SCRIPT.test(ch)) kind = 's';
  else if (/[\p{L}\p{N}]/u.test(ch)) kind = 'w';
  // No letter case in this script or a digit: never fails a capital check.
  const up = kind !== 'w' || ch !== low || ch.toUpperCase() === low;
  c = { f, kind, up };
  if (charMemo.size > 5000) charMemo.clear();
  charMemo.set(ch, c);
  return c;
}

/**
 * A text read once: its words with their places. `f` = folded letters,
 * `up` = starts with a capital (or a digit), `conn` = "&" or "and".
 */
function indexText(text) {
  const src = typeof text === 'string' ? text : '';
  const list = [];
  let cur = null;
  const close = () => {
    if (!cur) return;
    if (cur.f === 'and') cur.conn = true;
    if (cur.f) list.push(cur);
    cur = null;
  };
  for (let i = 0; i < src.length;) {
    const ch = String.fromCodePoint(src.codePointAt(i));
    const end = i + ch.length;
    const c = charOf(ch);
    if (c.kind === 'm') {
      if (cur) { cur.f += c.f; cur.end = end; }
    } else if (c.kind) {
      if (cur && cur.kind !== c.kind) close();
      if (!cur) cur = { f: '', start: i, end, up: c.up, caps: true, kind: c.kind };
      cur.f += c.f;
      cur.end = end;
      cur.caps = cur.caps && c.up;
    } else if (cur && (ch === "'" || ch === '\u2019') && /^s(?![\p{L}\p{N}])/iu.test(src.slice(end, end + 3))) {
      cur.end = end + 1;
      cur.poss = true;
      close();
      i = end + 1;
      continue;
    } else if (cur && ch === '+' && !/[\p{L}\p{N}]/u.test(src.slice(end, end + 1))) {
      // "A+ Plumbing" and "A Plus Plumbing" are one name.
      close();
      list.push({ f: 'plus', start: i, end, up: true, caps: true, kind: 'w' });
    } else {
      close();
      if (ch === '&') list.push({ f: '&', start: i, end, up: true, caps: true, kind: 'w', conn: true });
    }
    i = end;
  }
  close();
  const byFirst = new Map();
  list.forEach((w, i) => {
    for (const k of new Set([w.f[0], (otherNumber(w.f) || w.f)[0]])) {
      const at = byFirst.get(k);
      if (at) at.push(i); else byFirst.set(k, [i]);
    }
  });
  return { src, words: list, byFirst, letters: null };
}

/** The text without spaces, for names in a letter script. "\u0000" where a name cannot go on. */
function lettersOf(ti) {
  if (ti.letters) return ti.letters;
  let s = '';
  const at = [];
  const add = (f, start, end) => { for (const u of f) for (let k = 0; k < u.length; k += 1) at.push([start, end]); s += f; };
  for (let i = 0; i < ti.src.length;) {
    const ch = String.fromCodePoint(ti.src.codePointAt(i));
    const end = i + ch.length;
    const c = charOf(ch);
    if (c.kind) add(c.f, i, end);
    else if (!/[ \t\u00a0\-\u2010\u2011\u00b7\u30fb&'\u2019]/.test(ch)) add('\u0000', i, end);
    i = end;
  }
  ti.letters = { s, at };
  return ti.letters;
}

// ─── What the visitor told us about trade and place ─────────────────────────

const stem = (w) => (w.length > 5 ? w.replace(/(?:ings?|ers?|ies|ists?|ion|ry|s)$/, '') : w.replace(/s$/, ''));

/** The trades a list of words speaks of: "Smith Heating & Drain" gives hvac and plumbing. */
const tradesIn = (list) => new Set(list.map(familyOf).filter(Boolean));
/** Could a business of these trades be called this? Yes when one side names no trade we know. */
const tradesMeet = (a, b) => !a.size || !b.size || [...a].some((x) => [...b].some((y) => nearFamilies(x, y)));

/** The words that do not tell businesses apart in THIS audit: filler, service, area. */
function makeLexicon({ service, area, countryName } = {}) {
  const areaWords = new Set();
  const read = (v) => indexText(v).words.filter((w) => !w.conn).map((w) => canon(w.f));
  for (const part of String(area || '').split(',')) {
    const list = read(part);
    list.forEach((w) => areaWords.add(w));
    if (list.length >= 2) {
      const initials = list.map((w) => w[0]).join('');
      areaWords.add(initials);
      areaWords.add(`${initials}c`); // New York: "nyc"
    }
    const code = list.length === 1 ? list[0] : '';
    if (STATE_PAIRS.has(code)) STATE_PAIRS.get(code).forEach((w) => areaWords.add(w));
    for (const [k, v] of STATE_PAIRS) if (v.join(' ') === list.join(' ')) areaWords.add(k);
  }
  read(countryName).forEach((w) => areaWords.add(w));
  const serviceStems = new Set(read(service).filter((w) => w.length > 2).map(stem));
  const isFiller = (w) => FILLER.has(w) || FILLER.has(w.replace(/s$/, '')) || areaWords.has(w)
    || serviceStems.has(stem(w)) || LEGAL.has(w) || CREDENTIALS.has(w) || TITLES.has(w);
  const trades = tradesIn(read(service));
  return { areaWords, serviceStems, trades, isFiller, isArea: (w) => areaWords.has(w) };
}

const EMPTY_LEXICON = makeLexicon();

const LETTER_FILLER = words(`
  คลินิกทันตกรรม คลินิก ทันตกรรม ทันตแพทย์ บริษัท จำกัด มหาชน ห้างหุ้นส่วน ร้านอาหาร ร้าน โรงพยาบาล ศูนย์ สำนักงาน ทนายความ กฎหมาย สาขา ช่าง ประปา ไฟฟ้า
  株式会社 有限会社 合同会社 歯科 医院 クリニック 病院 事務所 法律 診所 牙科 醫院 公司 有限公司 餐廳
  치과 의원 병원 주식회사 법률사무소 식당 عيادة شركة مكتب طبيب
`).map((w) => indexText(w).words.map((x) => x.f).join('')).sort((a, b) => b.length - a.length);

/** "The" and "New" in front of a Thai, Japanese or Korean name. */
const LETTER_ARTICLES = ['เดอะ', 'นิว', 'ザ', 'ニュー', '더', '뉴'].map((w) => indexText(w).words.map((x) => x.f).join(''));

function letterResidue(squash, lex) {
  let rest = squash;
  for (const w of LETTER_FILLER) rest = rest.split(w).join('');
  for (const w of lex.areaWords) if (w.length >= 2) rest = rest.split(w).join('');
  return rest;
}

// ─── Names ──────────────────────────────────────────────────────────────────

const letterScript = (list) => list.some((w) => w.kind === 's');

/** A name as shown: one line, no wrapping marks, no trailing punctuation. */
function cleanDisplay(name) {
  return plainLine(name, 160).replace(/^["'\u201c\u2018*_\s]+|["'\u201d\u2019*_\s,;:|]+$/g, '').replace(/\s*\($/, '').trim();
}

/**
 * "J&J Plumbing", "A and H Electric": the initials are one word, and it tells
 * businesses apart. Only at the start, and only when "&" joins them or
 * nothing else in the name tells ("J. K. Rowling Dental" keeps its two).
 */
function joinInitials(list, source, lex) {
  let n = 0;
  while (n < list.length && list[n].kind === 'w' && list[n].f.length === 1 && /[a-z]/.test(list[n].f)) n += 1;
  if (n < 2) return list;
  const run = list.slice(0, n);
  const linked = /&|\band\b|\+/i.test(source.slice(run[0].end, run[n - 1].start));
  if (!linked && !list.slice(n).every((w) => lex.isFiller(canon(w.f)))) return list;
  const one = { ...run[0], f: run.map((w) => w.f).join(''), end: run[n - 1].end, up: run.every((w) => w.up), caps: run.every((w) => w.caps), initials: true };
  return [one, ...list.slice(n)];
}

/** "Smith & Sons" with the "and" a web address writes out: "smithandsons". '' when there is none. */
function andedOf(source, squash) {
  if (!/&|\band\b/i.test(source)) return '';
  const all = indexText(source).words.map((w) => (w.conn ? 'and' : canon(w.f)));
  const s = all.join('');
  const from = s.indexOf(squash[0]);
  for (let end = s.length; end > from; end -= 1) {
    const part = s.slice(from, end);
    if (part.length > squash.length && part.replace(/and/g, '') === squash.replace(/and/g, '')) return part;
  }
  return '';
}

/** Every word of the audit's own area is one place: "Acme Roofing Texas", "Acme Roofing Austin". */
const HERE = '@';

/** The place a name ends in: "Mr. Rooter of Dallas", "Acme Roofing Austin". [] when it names none. */
function placeOf(source, lex) {
  const list = indexText(source).words;
  const town = (w) => (lex.isArea(w) ? HERE : w);
  const at = list.findIndex((w, i) => i > 0 && PLACE_LINKS.has(w.f) && !w.up && list[i + 1] && list[i + 1].up);
  if (at > 0 && list.slice(0, at).some((w) => familyOf(w.f) || !lex.isFiller(w.f) || TITLES.has(w.f))) {
    const rest = list.slice(at + 1).filter((w) => !w.conn).map((w) => canon(w.f));
    // "Law Offices of John Smith" names a person, not a place. Only "of" makes
    // any word a place, "in" and "at" need a town we know.
    if (rest.some((w) => lex.isArea(w) || CITIES.has(w)) || (list[at].f === 'of' && (list.slice(0, at).some((w) => !lex.isFiller(w.f)) || TITLES.has(list[0].f)))) return rest.map(town);
  }
  const last = list.length > 1 ? canon(list[list.length - 1].f) : '';
  return last && (lex.isArea(last) || CITIES.has(last)) ? [town(last)] : [];
}

const elsewherePlace = (p) => !!p.place && p.place.length > 0 && !p.place.includes(HERE);
/** Two branches of one brand: both names carry a place and no word of it is the same. */
const otherPlace = (a = [], b = []) => a.length > 0 && b.length > 0 && !a.some((x) => b.includes(x));

/**
 * A name taken apart, or null when nothing is left.
 * { text, tokens, squash, telling, letters, needUp, caps, comma, initials, anded, place }
 */
function parseName(name, lex = EMPTY_LEXICON) {
  const text = cleanDisplay(name);
  if (!text) return null;
  // An answer that lists a business by its address: "ajaxplumbing.com".
  if (/^(?:www\.)?[\p{L}\p{N}-]{3,}\.(?:com|net|org|biz|info|co|io|us|co\.uk|com\.au|co\.th|es)$/iu.test(text)) {
    const p = parseName(labelOf(text).replace(/-+/g, ' '), lex);
    return p && { ...p, text };
  }
  // "Dr. med. dent. Thomas M\u00fcller": only behind Dr., "Dent Wizard" and "Med First" are names.
  const bare = text.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/^((?:Prof\.?\s+)?Dr\.?)\s+med\.\s*(?:dent\.\s*)?/i, '$1 ').trim() || text;
  const joined = bare.replace(/(?<![\p{L}\p{N}])(?:\p{L}\.){2,}(?:\p{L}(?![\p{L}\p{N}]))?/gu, (m) => `${m.replace(/\./g, '')} `);
  let list = indexText(joined).words.filter((w) => !w.conn);
  let titled = null;
  while (list.length > 1 && (list[0].f === 'the' || TITLES.has(list[0].f))) {
    titled = list[0].f === 'the' ? null : list[0];
    list = list.slice(1);
  }
  for (;;) {
    const last = list.length > 1 ? list[list.length - 1].f : '';
    if (LEGAL.has(last) || CREDENTIALS.has(last) || (SOFT_LEGAL.has(last) && list.length > 2)) list = list.slice(0, -1);
    else break;
  }
  if (!list.length) return null;
  list = joinInitials(list, joined, lex);
  const initials = new Set(list.filter((w) => w.initials).map((w) => w.f));
  const tokens = list.map((w) => canon(w.f));
  // "Mr. Rooter", "Dr. Dental": here the title IS the name.
  const link = tokens.findIndex((t, i) => i > 0 && PLACE_LINKS.has(t));
  const head = titled && !letterScript(list) && (link > 0 ? tokens.slice(0, link) : tokens).every((t) => lex.isFiller(t)) ? titled : null;
  if (head) tokens[0] = head.f + tokens[0];
  const squash = tokens.join('');
  const letters = letterScript(list);
  const named = list.filter((w) => !SMALL.has(w.f));
  return {
    text,
    tokens,
    squash,
    letters,
    umlaut: UMLAUT.test(text),
    telling: letters
      ? letterResidue(squash, lex).length >= 2
      : initials.size > 0 || tokens.some((t) => !lex.isFiller(t) && (t.length >= 2 || tokens.length === 1)),
    compound: !!head,
    initials,
    anded: andedOf(joined, squash),
    place: placeOf(joined, lex),
    needUp: named.length > 0 && named.every((w) => w.up),
    firstUp: list[0].up,
    caps: squash.length <= 3 && list.every((w) => w.caps),
    comma: bare.includes(','),
  };
}

/** "Mueller" and "M\u00fcller": an umlaut is often typed out. Only used next to a name that has one. */
const UMLAUT = /[\u00e4\u00f6\u00fc]|[aou]\u0308/i;
const shortUmlaut = (f) => f.replace(/([aou])e/g, '$1');

const sameToken = (a, b) => a === b || (a.length >= 3 && b === `${a}s`) || (b.length >= 3 && a === `${b}s`) || (!!a && otherNumber(a) === b);
/** The same word, or two words of one trade ("dental", "dentistry"). */
const sameTrade = (a, b) => sameToken(a, b) || (!!familyOf(a) && familyOf(a) === familyOf(b));

/** Words a business puts behind its name or leaves out ("Smith Law Firm", "Smith Law Group"). */
const ORG = new Set(words('group groups co company companies firm firms office offices practice team center centre clinic service services studio associate associates solutions specialist specialists the of and for'));

const plainWord = (p, t, lex) => !(p.initials && p.initials.has(t)) && lex.isFiller(t);

/** May a name made of plain words go on with these words and stay the same business? */
function plainTail(p, extra, lex) {
  const chosen = p.tokens.some((t) => CHOSEN.has(t));
  return extra.every((t) => COMPANY_WORDS.has(t) || lex.isArea(t) || (chosen && lex.isFiller(t) && !CHOSEN.has(t)));
}

/**
 * Two names without a telling word. "Austin Dental" is not "Austin Dental
 * Care", but "Reliable Plumbing" is "Reliable Plumbing & Drain": there the
 * owner chose the word, the place did not.
 */
function samePlain(s, l, lex) {
  if (s.telling || l.telling) return s.tokens.length === l.tokens.length && s.tokens.every((t, i) => sameToken(t, l.tokens[i]));
  if (s.tokens.length < 2 && l.tokens.length !== s.tokens.length) return false;
  const chosen = s.tokens.some((t) => CHOSEN.has(t));
  return s.tokens.every((t, i) => (chosen ? sameTrade : sameToken)(t, l.tokens[i])) && plainTail(s, l.tokens.slice(s.tokens.length), lex);
}

/**
 * Are these two names one business? Both parsed with the same lexicon.
 * `wide`: the answer used the business's own website, so an unclear name is it.
 */
function sameBusiness(a, b, lex = EMPTY_LEXICON, { wide = false } = {}) {
  if (!a || !b) return false;
  if (a.squash === b.squash) return true;
  if (otherPlace(a.place, b.place)) return false;
  if ((a.umlaut || b.umlaut)) {
    const plain = (p) => ({ ...p, tokens: p.tokens.map(shortUmlaut), squash: shortUmlaut(p.squash), umlaut: false });
    return sameBusiness(plain(a), plain(b), lex, { wide });
  }
  if (a.letters || b.letters) {
    const [s, l] = a.squash.length <= b.squash.length ? [a, b] : [b, a];
    if (!s.telling || s.squash.length < 4) return false;
    // A longer name is the same business when it only starts with a kind of
    // business: "The Smile Clinic" in Thai is not "Smile Clinic".
    const at = l.squash.indexOf(s.squash);
    return at === 0 || (at > 0 && (wide || letterResidue(l.squash.slice(0, at), lex) === ''));
  }
  const swap = a.tokens.length > b.tokens.length || (a.tokens.length === b.tokens.length && a.squash > b.squash);
  const [s, l] = swap ? [b, a] : [a, b];
  if (!s.telling || !l.telling) return samePlain(s, l, lex);
  // "smithplumbing" and "Smith Plumbing NYC": the short one written together.
  for (let k = 2; k <= l.tokens.length; k += 1) {
    if (l.tokens.slice(0, k).join('') === s.squash && l.tokens.slice(k).every(lex.isFiller)) return true;
  }
  // The telling words of the short name, in order.
  const taken = new Set();
  let last = -1;
  for (const t of s.tokens) {
    if (plainWord(s, t, lex)) continue;
    let at = last + 1;
    while (at < l.tokens.length && !sameToken(t, l.tokens[at])) at += 1;
    if (at >= l.tokens.length) return false;
    taken.add(at);
    last = at;
  }
  // Its trade: "Smith Dental" is not "Smith Plumbing". One shared word is
  // enough ("Smith Plumbing & Heating", "Smith Heating & Air").
  const trade = s.tokens.filter((t) => plainWord(s, t, lex) && !ORG.has(t) && !lex.isArea(t) && !CHOSEN.has(t));
  const shared = l.tokens.findIndex((x) => plainWord(l, x, lex) && trade.some((t) => sameTrade(t, x) || stem(t) === stem(x)));
  if (trade.length && shared < 0 && !(wide && tradesMeet(tradesIn(trade), tradesIn(l.tokens)))) return false;
  last = Math.max(last, shared);
  if (!wide && l.tokens.some((t, i) => i < last && !taken.has(i) && PLACE_WORDS.has(t) && !lex.isArea(t))) return false;
  // "Clínica Dental Muñoz" and "Clínica Dental Muñoz López": with the trade in
  // front, the word behind the name is one more name.
  const tells = s.tokens.map((t, i) => (plainWord(s, t, lex) ? -1 : i)).filter((i) => i >= 0);
  const tradeFirst = trade.length > 0 && tells.length === 1 && s.tokens.indexOf(trade[trade.length - 1]) < tells[0];
  if (!wide && tradeFirst && l.tokens[last + 1] && !plainWord(l, l.tokens[last + 1], lex)) return false;
  // Extra words of the long name. Before or between the telling words only
  // filler: "Joe Smith Plumbing" is not "Smith Plumbing". After them anything
  // goes for a name of two words or more ("Smith Plumbing Brooklyn").
  return l.tokens.every((t, i) => taken.has(i) || plainWord(l, t, lex) || (t.length === 1 && i < last) || (i > last && s.tokens.length >= 2));
}

// ─── Hosts ──────────────────────────────────────────────────────────────────

/** Website builders: every shop is its own site, so "kens.square.site" is not "square.site". */
const SHARED_ROOTS = new Set(words('square.site godaddysites.com weebly.com webflow.io carrd.co myshopify.com wixstudio.com wixstudio.io strikingly.com mystrikingly.com jimdofree.com jimdosite.com site123.me ueniweb.com'));
const SECOND_LEVEL = new Set(words('com co net org gov edu ac or ne go in web biz mil'));

function bareHost(value) {
  let h = String(value || '').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#\s]/)[0].split('@').pop().split(':')[0].replace(/\.+$/, '');
  try { h = new URL(`http://${h}`).hostname; } catch { return ''; }
  return h.replace(/^www\./, '');
}

/** The site a host belongs to: "blog.acme.com.sg" gives "acme.com.sg". */
function siteOf(host) {
  const h = bareHost(host);
  if (!h) return '';
  const root = registrableDomain(h);
  const parts = h.split('.');
  if (SHARED_ROOTS.has(root) && parts.length > 2) return parts.slice(-3).join('.');
  const rootParts = root.split('.');
  // A country's second level the shared list does not know ("acme.com.kh").
  if (rootParts.length === 2 && parts.length >= 3 && SECOND_LEVEL.has(rootParts[0]) && rootParts[1].length === 2) return parts.slice(-3).join('.');
  return root;
}

const sameSite = (a, b) => { const s = siteOf(a); return !!s && s === siteOf(b); };

/** The name part of a host, in its own script: "smith-plumbing". */
function labelOf(host) {
  const root = siteOf(host);
  const shown = /(^|\.)xn--/.test(root) ? domainToUnicode(root) || root : root;
  return shown.split('.')[0] || '';
}

const AFFIXES = new Set(words('the get go my our visit call try hello team inc llc ltd co corp usa us uk hq online web site app group official dr drs'));

/** The fewest letters of `label` that are not filler, area or service words. */
function labelResidue(label, lex) {
  const n = label.length;
  const best = new Array(n + 1).fill(0);
  for (let end = 1; end <= n; end += 1) {
    best[end] = best[end - 1] + 1;
    for (let start = Math.max(0, end - 16); start <= end - 2; start += 1) {
      const w = label.slice(start, end);
      if (best[start] < best[end] && (lex.isFiller(w) || (w.length > 3 && AFFIXES.has(w)))) best[end] = best[start];
    }
  }
  return best[n];
}

/** "smithplumbingnyc" without what is stuck to its ends: "smithplumbing". */
function labelCore(label, lex) {
  let core = label;
  const ends = [...lex.areaWords, ...AFFIXES].filter((w) => w.length >= 2).sort((a, b) => b.length - a.length);
  for (let changed = true; changed;) {
    changed = false;
    for (const w of ends) {
      if (core.length - w.length < 5) continue;
      if (core.endsWith(w)) { core = core.slice(0, -w.length); changed = true; break; }
      if (AFFIXES.has(w) && core.startsWith(w) && !lex.isArea(w)) { core = core.slice(w.length); changed = true; break; }
    }
  }
  return core;
}

const squashLabel = (label) => indexText(label).words.map((w) => w.f).join('');

/**
 * Does this website address belong to a business of this name?
 * `strict`: words that tell businesses apart may not follow the address.
 */
function labelMatches(label, parsed, lex = EMPTY_LEXICON, { strict = false } = {}) {
  if (!parsed) return false;
  if (labelFits(label, parsed, lex, strict)) return true;
  // smithandsonsplumbing.com for "Smith & Sons Plumbing".
  if (parsed.anded && labelFits(label, { ...parsed, squash: parsed.anded, tokens: [parsed.anded, ''] }, lex, strict)) return true;
  const at = parsed.tokens.findIndex((t) => otherNumber(t));
  if (at < 0) return false;
  const tokens = parsed.tokens.map((t, i) => (i === at ? otherNumber(t) : t));
  return labelFits(label, { ...parsed, tokens, squash: tokens.join('') }, lex, strict);
}

function labelFits(label, parsed, lex, strict) {
  const l = squashLabel(label);
  if (!l) return false;
  if (l === parsed.squash) return true;
  if (parsed.squash.length < 4) return false;
  const core = labelCore(l, lex);
  if (parsed.letters) return parsed.telling && (l.includes(parsed.squash) || (l.length >= 4 && parsed.squash.includes(l)));
  // "Dr. Jane Smith" at drjanesmith.com; "Smith Plumbing" at smithplumbingnyc.com.
  if (core === parsed.squash) return parsed.telling || parsed.tokens.length > 1;
  if (!parsed.telling) return false;
  // The name goes on with trade words: radiantplumbing.com, "Radiant Plumbing & Air".
  for (let k = 1; k < parsed.tokens.length; k += 1) {
    const head = parsed.tokens.slice(0, k).join('');
    if ((head !== core && head !== l) || head.length < 4 || lex.isFiller(head)) continue;
    // Two words or more, one of them telling: bluebonnetdrain.com, "Bluebonnet Drain & Pipe".
    if (!strict && k >= 2 && !elsewherePlace(parsed) && parsed.tokens.slice(0, k).some((t) => t.length >= 2 && !plainWord(parsed, t, lex))) return true;
    if (parsed.tokens.slice(k).every(lex.isFiller)) return true;
  }
  // The address goes on with trade words: smithplumbingandheating.com.
  if (l.startsWith(parsed.squash) && parsed.tokens.length >= 2) return labelResidue(l.slice(parsed.squash.length), lex) === 0;
  return false;
}

// ─── Finding a name in a text ───────────────────────────────────────────────

const ABBREVIATIONS = new Set(words('dr st mt ft co jr sr mrs mr ms drs bros'));

/** May a name go on from word a to word b? Same line, only a space, "-" or "'" between. */
function joins(ti, a, b, comma) {
  const gap = ti.src.slice(a.end, b.start);
  if (/^(?:[ \t\u00a0]{0,2}|[-\u2010\u2011\u00b7/'\u2019])$/.test(gap)) return true;
  if (/^\.[ \t\u00a0]?$/.test(gap)) return a.f.length <= 2 || ABBREVIATIONS.has(a.f);
  return comma && /^,[ \u00a0]$/.test(gap);
}

/** The ways one word of the text can be part of a squashed name. */
function altsOf(w) {
  if (w.alts) return w.alts;
  const alts = new Set([w.f, canon(w.f)]);
  if (otherNumber(w.f)) alts.add(otherNumber(w.f));
  if (w.poss) alts.add(`${w.f}s`);
  else if (w.f.length > 3 && w.f.endsWith('s')) alts.add(w.f.slice(0, -1));
  w.alts = [...alts];
  return w.alts;
}

function startsSentence(ti, w) {
  const before = ti.src.slice(Math.max(0, w.start - 6), w.start).replace(/["'\u201c\u2018(\u2022*]/g, '');
  return !before.trim() || /(?:\n|[.!?:]\s)\s*$/.test(before) || /(?:^|\n)\s*\d+[.)]?\s*$/.test(before);
}

/** The capital words that go on right after word j: "& Drain Service". */
function nameTail(ti, j) {
  const out = [];
  for (let k = j; k + 1 < ti.words.length && joins(ti, ti.words[k], ti.words[k + 1], false); k += 1) {
    const w = ti.words[k + 1];
    if (!w.conn && !w.up) break;
    if (!w.conn) out.push(canon(w.f));
  }
  return out;
}

/** "Mr. Rooter Plumbing" in "Mr. Rooter Plumbing of Dallas" when we look for the one of Austin. */
function elsewhere(ti, p, j, lex) {
  if (!p.place || !p.place.length) return false;
  const [link, town] = [ti.words[j + 1], ti.words[j + 2]];
  if (!link || !joins(ti, ti.words[j], link, false)) return false;
  const mine = (w) => p.place.includes(lex.isArea(w) ? HERE : w);
  if (CITIES.has(link.f) && link.up) return !mine(link.f);
  if (!PLACE_LINKS.has(link.f) || link.up || !town || !town.up || !joins(ti, link, town, false)) return false;
  // "Smith Plumbing in Round Rock" only says where it works.
  const where = nameTail(ti, j + 1);
  return !where.some(mine) && (link.f === 'of' || where.some((w) => CITIES.has(w)));
}

/** The rules a place must pass when the analyzer did not list the name (see the head of the file). */
function plausible(ti, p, i, j, lex) {
  const next = ti.words[j + 1];
  const prev = ti.words[i - 1];
  const goesOn = next && next.f !== 'and' && joins(ti, ti.words[j], next, false) ? (next.conn ? ti.words[j + 2] : next) : null;
  const nameGoesOn = !!goesOn && goesOn.up && !/^\d/.test(goesOn.f) && !LEGAL.has(goesOn.f) && !CREDENTIALS.has(goesOn.f) && !lex.isArea(goesOn.f);
  // "with Joe Smith Plumbing": a capital word right before is part of the name.
  const before = prev && !prev.conn && prev.up && joins(ti, prev, ti.words[i], false) && !LEADS.has(prev.f) && !TITLES.has(prev.f) && !/^\d/.test(prev.f);
  const tail = nameGoesOn ? nameTail(ti, j) : [];
  if (!p.telling) {
    // A shop called "Home": only when the analyzer says it is a name here.
    // "Reliable Plumbing & Drain" is still "Reliable Plumbing".
    // "Reliable Plumbing Services in Austin" can be a heading: only the analyzer can tell.
    const longer = nameGoesOn && !(p.tokens.some((t) => CHOSEN.has(t)) && plainTail(p, tail, lex) && tail.some((t) => familyOf(t)));
    return !longer && !before && (p.tokens.length > 1 || p.compound);
  }
  if (before && (!lex.isFiller(prev.f) || (PLACE_WORDS.has(prev.f) && !lex.isArea(prev.f)))) return false;
  // "Summit Dental" is not the roofer at summit.com.
  if (p.tokens.length === 1 && nameGoesOn && lex.trades && !tradesMeet(lex.trades, tradesIn(tail))) return false;
  if (p.tokens.length === 1 && !p.compound) {
    if (nameGoesOn && !lex.isFiller(goesOn.f)) return false;
    if (i === j && startsSentence(ti, ti.words[i]) && next && !next.up && joins(ti, ti.words[j], next, false) && !NAME_VERBS.has(next.f)) return false;
  }
  return true;
}

/**
 * Every place the text names `p`: [{ start, end }], in order.
 * `listed`: the analyzer says this name is in this text, so the guesses
 * about what stands around it are not needed.
 */
function findName(ti, p, lex = EMPTY_LEXICON, { listed = false } = {}) {
  if (!p || !p.squash) return [];
  const out = [];
  if (p.letters) {
    if (p.squash.length < 3 && !listed) return out;
    const { s, at } = lettersOf(ti);
    for (let k = s.indexOf(p.squash); k !== -1; k = s.indexOf(p.squash, k + p.squash.length)) {
      const start = at[k][0];
      let end = at[k + p.squash.length - 1][1];
      while (end < ti.src.length && /\p{M}/u.test(ti.src[end])) end += 1;
      const latinEdge = (/^[a-z0-9]/.test(p.squash) && /[a-z0-9]/i.test(ti.src[start - 1] || ''))
        || (/[a-z0-9]$/.test(p.squash) && /[a-z0-9]/i.test(ti.src[end] || ''));
      // "The ..." or "New ..." right before it: a longer name of somebody else.
      const article = LETTER_ARTICLES.some((a) => s.slice(0, k).endsWith(a) && !p.squash.startsWith(a));
      if (!latinEdge && (listed || !article)) out.push({ start, end });
    }
    return out;
  }
  const target = p.squash;
  const heads = new Set([target[0], ...altHeads(p.tokens[0])]);
  const starts = [...heads].flatMap((h) => ti.byFirst.get(h) || []).sort((a, b) => a - b);
  let free = -1;
  for (const i of starts) {
    if (i <= free || ti.words[i].conn) continue;
    let accs = [''];
    let j = i;
    let hit = -1;
    for (; j < ti.words.length; j += 1) {
      const w = ti.words[j];
      if (!w.conn || target.startsWith(w.f)) {
        const next = new Set();
        for (const acc of accs) {
          for (const alt of (p.umlaut ? [...altsOf(w), shortUmlaut(w.f)] : altsOf(w))) if (target.startsWith(alt, acc.length)) next.add(acc + alt);
          if (w.conn || (w.f.length === 1 && acc && p.tokens.length > 1)) next.add(acc); // "Jane A. Smith"
        }
        accs = [...next];
        if (!accs.length) break;
        if (accs.includes(target) && !w.conn) { hit = j; break; }
      }
      if (j + 1 >= ti.words.length || !joins(ti, w, ti.words[j + 1], p.comma && p.telling)) break;
    }
    if (hit < 0) continue;
    const span = ti.words.slice(i, hit + 1).filter((w) => !w.conn);
    const oneLong = span.length === 1 && target.length >= 8;
    const cased = oneLong || (p.needUp
      ? span.every((w) => w.up || SMALL.has(w.f))
      : (!p.firstUp || span[0].up));
    if (!cased || (p.caps && !span.every((w) => w.caps))) continue;
    if (elsewhere(ti, p, hit, lex)) continue;
    if (!listed && !plausible(ti, p, i, hit, lex)) continue;
    out.push({ start: ti.words[i].start, end: ti.words[hit].end });
    free = hit;
  }
  return out;
}

/** First letters a canonical word can start with in the text ("st" is also "Saint": same letter, "ft": "Fort"). */
function altHeads(token) {
  return token ? [token[0]] : [];
}

/** Places where the text writes the website itself ("smithplumbingnyc.com"). */
function findHost(text, host) {
  const h = bareHost(host);
  if (!h || typeof text !== 'string') return [];
  const forms = new Set([h]);
  if (/(^|\.)xn--/.test(h)) forms.add(domainToUnicode(h) || h);
  const out = [];
  for (const f of forms) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}-])(?:www\\.)?${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}-]|\\.[\\p{L}\\p{N}])`, 'giu');
    for (const m of text.matchAll(re)) out.push({ start: m.index, end: m.index + m[0].length });
  }
  return out;
}

// ─── The prospect ───────────────────────────────────────────────────────────

const TITLE_SPLIT = /\s+[|\u00b7\u2022:>-]+\s+|\s*\|\s*|:\s+/;

/** The parts of a page title that could be the name. */
function titleParts(title) {
  return plainLine(title, 200).split(TITLE_SPLIT).map((s) => s.trim()).filter((s) => s.length >= 3 && s.length <= 60);
}

const showWord = (w) => (/^(nyc|usa|la|sf|dc|uk|tx|ca|ny|fl|az|hvac|ac)$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1));

/**
 * A readable name from an address alone, for a site we could not read:
 * "smith-plumbing" and "smithplumbingnyc" give "Smith Plumbing" and
 * "Smith Plumbing NYC". Only long known words are cut out, so "theatre"
 * does not become "The Atre".
 */
function nameFromLabel(label, lex) {
  const known = (w) => (w.length >= 5 && lex.isFiller(w)) || (w.length >= 2 && lex.isArea(w));
  const split = (part) => {
    for (let n = part.length - 1; n >= 2; n -= 1) {
      const tail = part.slice(-n);
      const head = part.slice(0, -n);
      if (known(tail) && (head.length >= 3 || known(head))) return [...split(head), tail];
    }
    for (let n = part.length - 5; n >= 5; n -= 1) if (known(part.slice(0, n))) return [part.slice(0, n), part.slice(n)];
    return [part];
  };
  return label.split(/[-_]+/).filter(Boolean).flatMap((p) => (known(p) || LETTER_SCRIPT.test(p) ? [p] : split(p))).map(showWord).join(' ');
}

/**
 * Who the prospect is: every spelling an answer may use, checked against each
 * other so that a page builder's default title or a model's guess never
 * becomes a name we search for.
 *
 * @returns {{ host, label, name, names: string[], spellings: object[], lookalikes: object[], lex }}
 */
function buildIdentity({ host, businessName, brand, site, service, area, countryName } = {}) {
  const lex = makeLexicon({ service, area, countryName });
  const h = bareHost(host);
  const label = labelOf(h);
  const squash = squashLabel(label);
  const facts = (site && site.identity) || {};
  const accepted = [];
  const add = (p) => { if (p && !accepted.some((x) => x.text.toLowerCase() === p.text.toLowerCase())) accepted.push(p); };
  const read = (list) => (Array.isArray(list) ? list : [list]).map((n) => parseName(n, lex)).filter((p) => p && p.squash.length >= 2 && p.text.length <= 80);
  /** Backed by the address, or by a name we already trust. */
  const backed = (p) => labelMatches(label, p, lex)
    || accepted.some((x) => sameBusiness(x, p, lex))
    || (p.telling && p.tokens.some((t) => t.length >= 4 && !lex.isFiller(t) && squash.includes(t)));

  const typed = read(businessName);
  typed.map((p) => (/\p{Lu}/u.test(p.text) ? p : { ...p, needUp: true, firstUp: true })).forEach(add);
  const rivals = read(brand && brand.competitors);
  const alike = read(brand && brand.lookalikes);
  /** The site's own data, or the research, writes our name longer: "Austin Dental Care". */
  const longerName = (p) => !p.telling && ![...rivals, ...alike].some((r) => r.squash === p.squash)
    && (accepted.some((x) => !x.telling && x.tokens.length > 1 && onlyLonger(p, x, lex)) || (squash.length >= 8 && p.tokens.length > 2 && p.squash.startsWith(squash)));
  const schema = read(facts.schemaNames);
  const siteName = read(facts.siteName);
  const parts = read(titleParts(facts.title));
  const pageNames = [...schema, ...siteName, ...parts];
  pageNames.filter((p) => labelMatches(label, p, lex)).forEach(add);
  // The model read the web: its name counts, unless it is only trade words
  // that nothing else backs ("Austin Plumber").
  for (const p of read(brand && brand.name)) if (p.telling || backed(p) || pageNames.some((x) => x.squash === p.squash)) add(p);
  [...schema, ...siteName].filter((p) => backed(p) || longerName(p)).forEach(add);
  if (!accepted.length) [...schema, ...siteName].filter((p) => p.telling).slice(0, 1).forEach(add);
  // Plain words only, and one source: still better than a guess from the address.
  if (!accepted.length) [...read(brand && brand.name), ...schema, ...siteName].filter((p) => p.tokens.length > 1 && p.needUp && !p.tokens.some((t) => PLACE_LINKS.has(t))).slice(0, 2).forEach(add);
  parts.filter((p) => backed(p) && p.tokens.length <= 6).forEach(add);
  for (const p of read(brand && brand.spellings)) {
    // One word of a longer name ("Smith") would also find other businesses.
    if (p.tokens.length === 1 && !p.letters && !backed(p) && !p.caps && !/^\p{Lu}{4,6}$/u.test(p.text)) continue;
    if (p.tokens.length === 1 && !p.letters && accepted.some((x) => x.tokens.length > 1 && x.tokens.includes(p.tokens[0]))) continue;
    if (rivals.some((r) => r.squash === p.squash)) continue;
    if (p.telling ? true : backed(p) || longerName(p)) add(p);
  }
  for (const p of accepted) for (const t of tradesIn(p.tokens)) lex.trades.add(t);
  const place = [...new Set(accepted.flatMap((p) => p.place || []))];

  const name = accepted.length ? accepted[0].text : nameFromLabel(label, lex) || h;
  const spellings = [];
  const search = (p) => { if (p && p.squash.length >= 2 && !spellings.some((x) => x.squash === p.squash && x.needUp === p.needUp)) spellings.push(p); };
  for (const p of accepted) {
    search(p);
    // "Jane Smith Dentistry" is also written "Jane Smith".
    if (!p.letters && p.telling && p.tokens.length > 2) {
      let k = p.tokens.length;
      while (k > 2 && lex.isFiller(p.tokens[k - 1]) && p.tokens.slice(0, k - 1).some((t) => !lex.isFiller(t))) k -= 1;
      while (k > 1 && PLACE_LINKS.has(p.tokens[k - 1])) k -= 1;
      if (k < p.tokens.length && (k > 1 || p.compound)) search({ ...p, tokens: p.tokens.slice(0, k), squash: p.tokens.slice(0, k).join(''), derived: true, short: !p.compound && !tradesIn(p.tokens.slice(0, k)).size });
    }
  }
  // "Kim Dental" is also written "Kim Dentistry".
  for (const p of accepted.filter((x) => x.telling && !x.letters && x.tokens.length > 1)) {
    const at = p.tokens.findIndex((t) => FORMS[familyOf(t)] && !(p.initials && p.initials.has(t)));
    for (const form of at < 0 ? [] : FORMS[familyOf(p.tokens[at])]) {
      const tokens = p.tokens.map((t, i) => (i === at ? form : t));
      search({ ...p, tokens, squash: tokens.join(''), anded: '', needUp: true, firstUp: true, derived: true });
    }
  }
  // The address as a name: "SmithPlumbingNYC", or "Smith Plumbing" when all we have is smithplumbingnyc.com.
  const fromLabel = parseName(label.replace(/[-_]+/g, ' '), lex);
  if (fromLabel) {
    const residue = fromLabel.letters ? 0 : labelResidue(squash, lex);
    const core = fromLabel.letters ? squash : labelCore(squash, lex);
    for (const s of new Set([squash, core])) {
      const known = accepted.some((x) => x.squash === s);
      const partOfName = accepted.some((x) => x.tokens.length > 1 && x.tokens.includes(s));
      const telling = fromLabel.letters ? fromLabel.telling : residue >= 3;
      if (known || partOfName || s.length < 5 || (!telling && accepted.length)) continue;
      const split = fromLabel.squash === s ? fromLabel.tokens : [s];
      search({ ...fromLabel, tokens: split, squash: s, telling, needUp: true, firstUp: true, caps: false, comma: false, compound: split.length > 1 || residue < s.length });
    }
    if (!accepted.length && !spellings.length) search({ ...fromLabel, needUp: true, firstUp: true, compound: false });
  }
  const lookalikes = alike.filter((p) => !accepted.some((x) => x.squash === p.squash) && !labelMatches(label, p, lex, { strict: true }));
  return { host: h, label, name, names: accepted.map((p) => p.text), spellings: spellings.map((p) => ({ ...p, place })), accepted, lookalikes, place, lex };
}

/**
 * Is a name from the analyzer's list the prospect?
 * `wide`: the answer used the prospect's own website as a source.
 */
function isOwnName(name, id, { wide = false } = {}) {
  const p = parseName(name, id.lex);
  if (!p) return false;
  if (id.lookalikes.some((x) => x.squash === p.squash)) return false;
  // "Mr. Rooter of Dallas" is not "Mr. Rooter of Austin", also at mrrooter.com.
  if (otherPlace(id.place, p.place)) return false;
  // boulder.dental: the tracker lists "Boulder" wherever the town is named.
  if (p.squash === squashLabel(id.label) && id.lex.isArea(p.squash) && !id.accepted.some((x) => x.squash === p.squash)) return false;
  if (id.spellings.some((x) => x.squash === p.squash)) return true;
  // A name alone is not enough for another trade: "Summit Dental" is not the
  // roofer at summit.com. A shared word is: "ABC Home & Commercial Pest Control".
  const trade = wide || p.letters || tradesMeet(id.lex.trades, tradesIn(p.tokens));
  const shares = (x) => x.tokens.some((t) => plainWord(x, t, id.lex) && !ORG.has(t) && !id.lex.isArea(t) && p.tokens.some((u) => sameTrade(t, u)));
  return id.accepted.some((x) => (trade || shares(x)) && sameBusiness(x, p, id.lex, { wide })) || (trade && labelMatches(id.label, p, id.lex));
}

const covers = (outer, inner) => outer.start <= inner.start && outer.end >= inner.end && outer.end - outer.start > inner.end - inner.start;

/** Longest first at the same place, no overlaps, in order. */
function tidySpans(spans) {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  for (const s of sorted) if (!out.length || s.start >= out[out.length - 1].end) out.push(s);
  return out;
}

/** "Austin Dental" and "Austin Dental Clinic": one more plain word behind a name made of plain words. */
const onlyLonger = (long, short, lex) => long.squash !== short.squash && long.tokens.length > short.tokens.length
  && short.tokens.every((t, i) => sameToken(t, long.tokens[i])) && long.tokens.slice(short.tokens.length).every(lex.isFiller);

// "I could not find reviews for a business named Smith Plumbing": the answer
// repeats the name, it does not name the business.
const NOT_FOUND = [
  /(?:could|can|did|do|does|was|were|am|is|are)(?:\s?n[o'\u2019]t|['\u2019]t|not|\s+not)(?:\s+able\s+to)?\s+(?:\w+\s+){0,2}(?:find|locate|verify|confirm|identify|have\s+(?:any\s+|enough\s+|specific\s+)*(?:information|info|details|data|reviews|records?))\b/iu,
  /\bunable to\s+(?:\w+\s+)?(?:find|locate|verify|confirm|identify)\b/iu,
  /\bno\s+(?:\w+\s+){0,2}(?:information|info|reviews?|results?|records?|listings?|mentions?|evidence|data|details)\s+(?:about|for|on|of|found)\b/iu,
  /\bno\s+(?:pude|pudimos|puedo|he podido|logr[e\u00e9])\s+(?:encontrar|verificar|confirmar)\b|\bno\s+(?:encontr[e\u00e9]|hay informaci[o\u00f3]n|tengo informaci[o\u00f3]n)/iu,
  /\u0e44\u0e21\u0e48\u0e1e\u0e1a|\u0e44\u0e21\u0e48\u0e21\u0e35\u0e02\u0e49\u0e2d\u0e21\u0e39\u0e25/u,
];
/** "Smith Plumbing did not come up in my search". */
const NOT_FOUND_AFTER = /^\s+(?:did|does|do)(?:\s+not|n['\u2019]t)\s+(?:(?:come|show|turn)\s+up\b|appear\s+in\s+(?:my|the|any)\s+(?:\w+\s+)?(?:search|results?)\b)/iu;
// "I could not find a better plumber than Smith Plumbing", "..., but Smith Plumbing is good".
const TURNS = /\b(?:than|besides|except|but|instead|however|although|other than|try|call|recommend|que|excepto|pero|sino)\b|[,;:]|\u0e41\u0e15\u0e48/iu;

/** "Dr. Jane Smith", "Jane Smith, DDS": a person, not a part of town ("in Park Slope"). */
const aboutPerson = (text, span) => /(?:^|[^\p{L}])(?:dr|prof|doctor|attorney|dra)\.?\s+$/iu.test(text.slice(Math.max(0, span.start - 12), span.start))
  || /^,?\s+(?:DDS|DMD|MD|DO|DC|DPM|DVM|OD|CPA|Esq|D\.D\.S|D\.M\.D|M\.D)(?![\p{L}\p{N}])/u.test(text.slice(span.end, span.end + 12));

/** Does the sentence say that it found nothing about the name at this place? */
function saysNotFound(text, span) {
  const from = Math.max(text.lastIndexOf('\n', span.start - 1), text.lastIndexOf('. ', span.start - 1), text.lastIndexOf('! ', span.start - 1), text.lastIndexOf('? ', span.start - 1));
  const before = text.slice(Math.max(from + 1, span.start - 160), span.start);
  if (NOT_FOUND_AFTER.test(text.slice(span.end, span.end + 60))) return true;
  return NOT_FOUND.some((re) => {
    const m = re.exec(before);
    // "If you cannot find a plumber" is about the reader, not about the name.
    return !!m && !/\byou\s*$/i.test(before.slice(0, m.index)) && !TURNS.test(before.slice(m.index + m[0].length));
  });
}

/**
 * Every place an answer names the prospect.
 *
 * @param {object} ti indexText(answer text)
 * @param {object} id buildIdentity
 * @param {object} [p]
 * @param {string[]} [p.listed] the business names the analyzer found in this answer
 * @param {{ at, len, url }[]} [p.links] the linked words (text.toPlainText)
 * @param {boolean} [p.cited] the answer used the prospect's own website as a source
 * @returns {{ spans: { start, end }[], names: string[], named: boolean }} names: which of
 *   `listed` are the prospect. named: the answer really names it.
 */
function findOwn(ti, id, { listed = [], links = [], cited = false } = {}) {
  const parsed = listed.map((name) => ({ name, p: parseName(name, id.lex) })).filter((x) => x.p);
  let mine = parsed.filter((x) => isOwnName(x.name, id));
  let turnedDown = false;
  const counts = (s) => { const no = saysNotFound(ti.src, s); turnedDown = turnedDown || no; return !no; };
  const read = () => {
    const own = mine.flatMap((x) => {
      const at = findName(ti, x.p, id.lex, { listed: true });
      const here = at.length && id.place.length ? findName(ti, { ...x.p, place: id.place }, id.lex, { listed: true }) : at;
      turnedDown = turnedDown || here.length < at.length;
      return here;
    });
    const others = parsed.filter((x) => !mine.includes(x)).map((x) => x.p).concat(id.lookalikes)
      .flatMap((p) => findName(ti, p, id.lex, { listed: true }));
    const exact = new Set(parsed.map((x) => x.p.squash));
    // The name without its trade word can be a part of town ("Park Slope Dental"):
    // when the analyzer read this answer and did not list it, only a person counts.
    for (const p of id.spellings) {
      const on = exact.has(p.squash);
      const at = findName(ti, p, id.lex, { listed: on });
      own.push(...(p.short && !on && listed.length ? at.filter((s) => aboutPerson(ti.src, s)) : at));
    }
    return own.filter((s) => !others.some((o) => covers(o, s))).filter(counts);
  };
  let kept = read();
  if (!kept.length && cited && !turnedDown) {
    // It read the prospect's site and names "Austin Dental Clinic": that is
    // "Austin Dental", although without the source we could not say so.
    const plain = id.accepted.filter((x) => !x.telling && x.tokens.length > 1);
    mine = parsed.filter((x) => isOwnName(x.name, id, { wide: true })
      || (!id.lookalikes.some((l) => l.squash === x.p.squash) && plain.some((s) => onlyLonger(x.p, s, id.lex))));
    kept = read();
  }
  kept.push(...findHost(ti.src, id.host).filter(counts));
  // The engine links the prospect's own site under a name we did not know.
  for (const l of links) {
    if (!sameSite(l.url, id.host)) continue;
    const told = indexText(ti.src.slice(l.at, l.at + l.len)).words
      .some((w) => w.up && w.f.length >= 3 && !id.lex.isFiller(w.f) && id.spellings
        .some((p) => p.tokens.some((t) => sameToken(t, canon(w.f))) || (w.f.length >= 5 && p.squash.includes(w.f))));
    if (told && counts({ start: l.at, end: l.at + l.len })) kept.push({ start: l.at, end: l.at + l.len });
  }
  // A name the analyzer listed counts also when we do not find its place,
  // but not when every place we found says something else.
  // The tracker adds the address label itself wherever that word stands ("helps brands thrive"): that needs a place with its capital.
  const real = (x) => x.p.squash !== squashLabel(id.label) || findName(ti, { ...x.p, needUp: true }, id.lex, { listed: true }).length > 0;
  return { spans: tidySpans(kept), names: mine.map((x) => x.name), named: kept.length > 0 || (mine.some(real) && !turnedDown) };
}

// ─── Directories and other names that are never a rival ─────────────────────

const DIRECTORY_TAIL = new Set(words('reviews review ratings listings listing profile profiles local ads search leads pros places map maps directory com app business page pages website site guide'));
/** Names that are never a local business, whatever follows: "Reddit r/Austin". */
const ALWAYS_SITES = new Set(words('reddit yelp google facebook instagram youtube tiktok linkedin quora wikipedia nextdoor craigslist tripadvisor angi homeadvisor thumbtack healthgrades zocdoc avvo trustpilot'));
/** Shops and newspapers an answer mentions next to the businesses. */
const BIG_SHOPS = new Set(words('homedepot walmart costco amazon target menards ikea bestbuy acehardware samclub ebay'));
const LOWES = /^lowe['\u2019]?s$/i;
const PRESS_TAIL = new Set(words('chronicle tribune magazine herald gazette newspaper statesman times journal monthly'));
const ASSISTANTS = new Set(words('chatgpt openai gemini perplexity claude anthropic copilot siri alexa'));

/** Yelp, "Yelp Austin", "Angi (formerly Angie's List)": a site that lists businesses. */
function isDirectory(name, lex = EMPTY_LEXICON) {
  if (config.isDirectoryName(name)) return true;
  const p = parseName(name, lex);
  if (!p) return false;
  if (config.isDirectoryName(p.tokens.join(' '))) return true;
  if (ALWAYS_SITES.has(p.tokens[0]) || BIG_SHOPS.has(p.squash) || LOWES.test(p.text)) return true;
  if (p.tokens.length > 1 && PRESS_TAIL.has(p.tokens[p.tokens.length - 1]) && !tradesIn(p.tokens).size) return true;
  if (/^[\w-]+(?:\.[\w-]+)+$/.test(p.text) && config.isDirectoryHost(p.text)) return true;
  for (let k = p.tokens.length - 1; k > 0; k -= 1) {
    if (config.isDirectoryName(p.tokens.slice(0, k).join(' '))
      && p.tokens.slice(k).every((t) => DIRECTORY_TAIL.has(t) || lex.isArea(t))) return true;
  }
  return false;
}

/** "Silver Spring, MD 20910": a town with its state. A person with a title ("John Lee, MD") only in a medical audit. */
function isTown(name, lex = EMPTY_LEXICON, { people = false } = {}) {
  const text = cleanDisplay(name);
  const m = /^([\p{L} .'\u2019-]+),\s*([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?$/u.exec(text);
  if (!m || !STATE_PAIRS.has(m[2].toLowerCase())) return /^[\p{L} .'\u2019-]+,?\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?$/u.test(text);
  if (/\d/.test(text)) return true;
  // "Carter Morse, PA" is a firm. Without a zip code only the audit's own state, or one that reads as a title.
  if (m[2] === 'PA' || !(lex.isArea(m[2].toLowerCase()) || /^(?:MD|DC)$/.test(m[2]))) return false;
  if (people && /^(?:MD|DC)$/.test(m[2]) && !lex.isArea(m[2].toLowerCase())) return false;
  return !tradesIn(indexText(m[1]).words.map((w) => w.f)).size;
}

const isAssistant = (name) => { const p = parseName(name); return !!p && ASSISTANTS.has(p.tokens[0]); };

module.exports = {
  indexText,
  makeLexicon,
  parseName,
  sameBusiness,
  bareHost,
  siteOf,
  sameSite,
  labelOf,
  labelMatches,
  findName,
  findHost,
  buildIdentity,
  isOwnName,
  findOwn,
  tidySpans,
  covers,
  isDirectory,
  isAssistant,
  isTown,
  cleanDisplay,
};
