'use strict';

/**
 * AI Audits: reads one page of a stranger's website (aud/maps/
 * site-readiness.md 6). HTML in, small facts out, every fact with a cap.
 *
 * The HTML was made by anyone, so this runs in its own thread with a time and
 * memory limit (sitePageThread.js), never on the thread that serves the API.
 * The requires stay light for that reason: no models, no services. What needs
 * them is done by siteRules.finishPage on the other side.
 */

const cheerio = require('cheerio');
const { isFaqHeadingText } = require('../faqHeading');

/** Scripts written without spaces between words. */
const NO_SPACE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const clean = (s, max = 300) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
const MAX_URL = 2000;

// ─── Text of an element ─────────────────────────────────────────────────────

const NEVER_TEXT = new Set(['script', 'style']);
const NOT_READ = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'head']);
/** These end a word: "<li>Leaks</li><li>Drains</li>" is two words. */
const ENDS_WORD = new Set('p li h1 h2 h3 h4 h5 h6 br div section article td th dt dd a span button label'.split(' '));

/**
 * The text under `root`, in one walk without recursion: nested elements must
 * not cost more than their number. Stops after `maxChars` or `maxNodes`.
 */
function walkText(root, { maxChars = Infinity, maxNodes = Infinity, skip = NEVER_TEXT, spaced = false } = {}) {
  const out = [];
  let chars = 0;
  let nodes = 0;
  let node = root;
  while (node) {
    nodes += 1;
    if (nodes > maxNodes || chars >= maxChars) break;
    if (node.type === 'text') {
      const part = node.data.slice(0, Math.max(0, maxChars - chars));
      out.push(part);
      chars += part.length;
    }
    if (node.children && node.children.length && !(node !== root && skip.has(node.name))) {
      node = node.children[0];
      continue;
    }
    // Up to the next element that has a neighbour.
    while (node) {
      if (spaced && ENDS_WORD.has(node.name)) out.push(' ');
      if (node === root) return out.join('');
      if (node.next) {
        node = node.next;
        break;
      }
      node = node.parent;
    }
  }
  return out.join('');
}

/** The start of an element's text, for a heading or a link. */
const textOf = (el, max) => clean(walkText(el, { maxChars: max * 10, maxNodes: 500 }), max);

/** How many headings, and how many of the smaller things, are read from one page. */
const MAX_HEADINGS = 500;
const MAX_FEW = 20;

function countWords(text) {
  if (!NO_SPACE.test(text)) return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  let n = 0;
  for (const s of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text.slice(0, 200000))) if (s.isWordLike) n += 1;
  return n;
}

// ─── JSON-LD ────────────────────────────────────────────────────────────────

const BUSINESS_TYPES = new Set(('Organization Corporation LocalBusiness ProfessionalService Store Restaurant FoodEstablishment BarOrPub Bakery CafeOrCoffeeShop '
  + 'Dentist Physician MedicalBusiness MedicalClinic MedicalOrganization Hospital Pharmacy Optician VeterinaryCare '
  + 'LegalService Attorney Notary AccountingService FinancialService InsuranceAgency BankOrCreditUnion RealEstateAgent '
  + 'HomeAndConstructionBusiness Plumber Electrician HVACBusiness RoofingContractor GeneralContractor HousePainter Locksmith MovingCompany '
  + 'AutomotiveBusiness AutoRepair AutoDealer AutoBodyShop HealthAndBeautyBusiness BeautySalon HairSalon DaySpa NailSalon TattooParlor HealthClub '
  + 'SportsActivityLocation ExerciseGym LodgingBusiness Hotel Resort BedAndBreakfast TravelAgency ChildCare EducationalOrganization School CollegeOrUniversity '
  + 'EmploymentAgency DryCleaningOrLaundry SelfStorage FuneralHome AnimalShelter EntertainmentBusiness EventVenue NGO OnlineStore OnlineBusiness NewsMediaOrganization').split(' '));
/** Under these keys a business is somebody else (a reviewer, a brand sold). */
const SKIP_KEYS = new Set(['review', 'reviews', 'author', 'brand', 'itemReviewed', 'seller', 'manufacturer', 'sponsor', 'memberOf', 'parentOrganization', 'worksFor', 'alumniOf', 'affiliation']);
const typeList = (v) => (Array.isArray(v) ? v : [v]).filter((x) => typeof x === 'string').map((x) => x.replace(/^(?:https?:\/\/schema\.org\/|schema:)/i, ''));

function readJsonLd($) {
  const out = { blocks: 0, invalid: 0, types: new Set(), business: [], faq: false, dates: [], sameAs: new Set() };
  let nodes = 0;
  const walk = (v, depth, skipped) => {
    if (!v || typeof v !== 'object' || depth > 8 || (nodes += 1) > 5000) return;
    if (Array.isArray(v)) {
      v.forEach((x) => walk(x, depth + 1, skipped));
      return;
    }
    const types = typeList(v['@type']);
    types.forEach((t) => out.types.add(t));
    if (types.some((t) => t === 'FAQPage' || t === 'QAPage')) out.faq = true;
    if (!skipped && types.some((t) => BUSINESS_TYPES.has(t)) && typeof v.name === 'string' && v.name.trim()) {
      const places = [].concat(v.address || [], v.areaServed || []).slice(0, 30)
        .flatMap((a) => (typeof a === 'string' ? [a] : [a && a.addressLocality, a && a.addressRegion, a && a.name]))
        .filter((s) => typeof s === 'string').map((s) => clean(s, 120));
      out.business.push({ type: types.find((t) => BUSINESS_TYPES.has(t)), name: clean(v.name, 120), hasPhone: !!v.telephone, hasAddress: !!v.address, places });
      for (const s of [].concat(v.sameAs || [])) if (typeof s === 'string' && s.length < 500) out.sameAs.add(s);
    }
    for (const k of ['dateModified', 'datePublished', 'uploadDate']) if (typeof v[k] === 'string') out.dates.push(v[k]);
    for (const k of Object.keys(v)) if (v[k] && typeof v[k] === 'object') walk(v[k], depth + 1, skipped || SKIP_KEYS.has(k));
  };
  $('script[type="application/ld+json" i]').each((_, el) => {
    const raw = $(el).text().replace(/^\s*(?:<!--|\/\*\s*<!\[CDATA\[\s*\*\/|<!\[CDATA\[)/, '').replace(/(?:-->|\/\*\s*\]\]>\s*\*\/|\]\]>)\s*$/, '').trim();
    if (!raw) return;
    out.blocks += 1;
    try {
      walk(JSON.parse(raw), 0, false);
    } catch {
      out.invalid += 1;
    }
  });
  return { ...out, types: [...out.types].slice(0, 40).map((t) => t.slice(0, 80)), business: out.business.slice(0, 5), dates: out.dates.slice(0, 50), sameAs: [...out.sameAs].slice(0, 20) };
}

// ─── Links to the pages a buyer (and an AI) looks for ───────────────────────

// Whole path segments and whole link texts only: /about|team/ would match
// "/water-damage-restoration/" and /contact/ would match "/contactlens/".
const SEG = {
  about: /^(about|about-?us|about-\d+|about-(?:the|our)-.*|who-we-are|our-?story|our-?team|the-team|team|meet-.*team|our-company|company|ueber-uns|uber-uns|%C3%BCber-uns|über-uns|unternehmen|quienes-somos|sobre|sobre-nosotros|sobre-nos|nosotros|a-propos|qui-sommes-nous|chi-siamo|over-ons|om-os|om-oss|เกี่ยวกับเรา|corporate|company-profile)$/i,
  contact: /^(contact|contact-?us|contact-\d+|contacts|get-in-touch|kontakt|contacto|contactenos|contato|contatti|contactez-nous|nous-contacter|contact-?form|ติดต่อเรา|locations?|find-us|visit-us|inquiry|impressum)$/i,
  faq: /^(faqs?|frequently-asked-questions|questions|haeufige-fragen|häufige-fragen|preguntas-frecuentes|perguntas-frequentes|foire-aux-questions|domande-frequenti|help|คำถามที่พบบ่อย)$/i,
};
const TEXT = {
  about: /^(about|about us|about our .{1,20}|our story|our team|meet the team|who we are|company|über uns|quiénes somos|sobre nosotros|sobre nós|nosotros|à propos|qui sommes-nous ?\??|chi siamo|over ons|om os|om oss|เกี่ยวกับเรา|เกี่ยวกับ.{0,20}|会社概要|会社案内|关于我们|회사소개)$/iu,
  contact: /^(contact|contact us|get in touch|kontakt|contacto|contáctanos|contato|fale conosco|contatti|contactez-nous|ติดต่อ|ติดต่อเรา|お問い合わせ|联系我们|문의|impressum)$/iu,
  faq: /^(faqs?|frequently asked questions|common questions|häufige fragen|preguntas frecuentes|perguntas frequentes|foire aux questions|domande frequenti|คำถามที่พบบ่อย|よくある(?:ご)?質問|常见问题|자주 묻는 질문)$/iu,
};

/** `site`: the page's registrable domain. */
function findLinks($, pageUrl, site) {
  const own = (host) => host === site || host.endsWith(`.${site}`);
  const found = { about: null, contact: null, faq: null };
  const byText = { about: null, contact: null, faq: null };
  $('a[href]').slice(0, 2000).each((_, el) => {
    let u;
    try { u = new URL($(el).attr('href'), pageUrl); } catch { return; }
    if (!/^https?:$/.test(u.protocol) || u.href.length > MAX_URL || !own(u.hostname)) return;
    u.hash = '';
    let path = u.pathname;
    try { path = decodeURIComponent(path); } catch { /* keep it encoded */ }
    const segs = path.split('/').filter(Boolean).map((s) => s.replace(/\.(html?|php|aspx?)$/i, '').replace(/_/g, '-'));
    if (!segs.length) return;
    const text = textOf(el, 60) || clean($(el).attr('aria-label'), 60);
    for (const k of Object.keys(found)) {
      if (!found[k] && segs.some((s) => SEG[k].test(s))) found[k] = u.href;
      if (!byText[k] && text && TEXT[k].test(text)) byText[k] = u.href;
    }
  });
  for (const k of Object.keys(found)) found[k] = found[k] || byText[k];
  return found;
}

// Thai has no question mark of its own: a question ends with one of these.
const THAI_QUESTION = /(ไหม|หรือไม่|อย่างไร|ยังไง|อะไร|เท่าไหร่|เท่าไร|ทำไม|ที่ไหน|เมื่อไหร่|กี่(?:วัน|บาท|ครั้ง|เดือน))\s*\??$/;
const isQuestion = (t) => t.length >= 8 && t.length <= 200 && (/[?？؟]\s*$/.test(t) || THAI_QUESTION.test(t));

// "Need a plumber today?" is a slogan, not a question a customer asks.
const SELLS = /^(?:need|looking for|searching for|in need of|want|ready|are you (?:ready|looking)|tired of|thinking (?:of|about)|interested in|why (?:choose|us|(?:hire|trust|work with) us)|what are you waiting for|(?:have|got)(?: any| a| more)? (?:questions?|projects?)|still have|(?:any|more) questions|how can we help|can we help|what can we do for you)\b/i;

/**
 * Everything the rules need from one page's HTML, but for what
 * siteRules.finishPage adds. `site`: the registrable domain of the page,
 * `robotsHeader`: its X-Robots-Tag.
 */
function readRaw(html, { url, site, robotsHeader = '', truncated = false } = {}) {
  const $ = cheerio.load(html);
  const ld = readJsonLd($);
  const micro = [...new Set($('[itemtype]').toArray().flatMap((el) => typeList(String($(el).attr('itemtype')).split(/\s+/))))];
  const metas = $('meta').toArray().map((el) => ({ name: String($(el).attr('name') || $(el).attr('property') || '').toLowerCase(), content: String($(el).attr('content') || '') }));
  const meta = (n) => (metas.find((m) => m.name === n && m.content.trim()) || {}).content || '';
  const directives = [String(robotsHeader || ''), ...metas.filter((m) => ['robots', 'googlebot', 'bingbot'].includes(m.name)).map((m) => m.content)].slice(0, 50).map((d) => d.slice(0, 1000));
  const h1El = $('h1').toArray().slice(0, MAX_FEW).map((el) => textOf(el, 200) || clean($(el).find('img[alt]').attr('alt') || $(el).attr('aria-label'), 200)).filter(Boolean);
  const canon = $('link[rel~="canonical" i][href]').toArray().slice(0, MAX_FEW).map((el) => {
    try { return new URL($(el).attr('href').trim(), url).href.slice(0, MAX_URL); } catch { return null; }
  }).filter(Boolean);
  const links = findLinks($, url, site);
  const heads = $('h2,h3,h4,h5,summary,dt,[aria-expanded]').toArray().slice(0, MAX_HEADINGS).map((el) => textOf(el, 220));
  const questions = [...new Set(heads.filter((t) => isQuestion(t) && !SELLS.test(t)))];
  const faqHeading = heads.some((t) => isFaqHeadingText(t) || TEXT.faq.test(t));
  const timeDates = $('time[datetime]').toArray().slice(0, 50).map((el) => clean($(el).attr('datetime'), 40));
  const hrefs = $('a[href]').toArray().map((el) => String($(el).attr('href')));
  const scripts = $('script[src]').length;
  const mount = $('#root,#app,#__next,#__nuxt,#___gatsby,app-root,[data-reactroot]').length > 0;
  const noscriptJs = $('noscript').toArray().slice(0, MAX_FEW).some((el) => /javascript/i.test(textOf(el, 2000)));
  const siteName = clean(meta('og:site_name'), 120);
  const lang = clean($('html').attr('lang'), 20) || null;
  const titleEl = $('head > title').get(0) || $('title').get(0);
  const title = titleEl ? textOf(titleEl, 300) : '';
  const body = $('body').get(0);
  const text = body ? clean(walkText(body, { skip: NOT_READ, spaced: true }), 400000) : '';
  const copyright = [...text.matchAll(/(?:©|\(c\)|copyright)[^\d]{0,40}((?:19|20)\d\d)(?:\s*[-\u2013\u2014]\s*((?:19|20)\d\d))?/gi)].map((m) => Number(m[2] || m[1]));
  return {
    url, truncated, title, metaDescription: clean(meta('description'), 1000), h1: h1El[0] || '', siteName, lang,
    directives,
    nosnippet: directives.some((d) => d.split(',').some((p) => /^(?:[a-z-]+:\s*)?(nosnippet|max-snippet:\s*0)$/i.test(p.trim()))),
    canonicals: [...new Set(canon)], words: countWords(text), scripts, mount, noscriptJs, text: text.slice(0, 60000), hrefs: hrefs.join(' ').slice(0, 60000),
    schema: { blocks: ld.blocks, invalid: ld.invalid, types: ld.types, business: ld.business, faq: ld.faq || micro.includes('FAQPage'), micro: micro.filter((t) => BUSINESS_TYPES.has(t)), sameAs: ld.sameAs },
    questions: questions.slice(0, 20), faqHeading, links,
    phone: hrefs.some((h) => /^(tel|https?:\/\/(?:wa\.me|line\.me|lin\.ee))/i.test(h)) || ld.business.some((b) => b.hasPhone) || /(?:\+?\d[\s().-]{0,2}){9,14}\d?/.test(text),
    email: hrefs.some((h) => /^mailto:/i.test(h)),
    address: ld.business.some((b) => b.hasAddress) || $('address').length > 0,
    dates: [...ld.dates, ...timeDates, meta('article:modified_time'), meta('og:updated_time')].filter(Boolean).map((d) => d.slice(0, 40)),
    copyright: copyright.length ? Math.max(...copyright) : null,
  };
}

module.exports = { NO_SPACE, BUSINESS_TYPES, readRaw, countWords, isQuestion };
