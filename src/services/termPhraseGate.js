/**
 * Read-time repair of a stored analysis (QA B41, B77, B21).
 *
 * Terms and targets are frozen in Mongo at analysis time. This module applies
 * the SEO engine's deterministic rules when a stored benchmark is served to
 * the editor (getBenchmark) or handed to the AI (benchmarkToContentBrief), so
 * existing articles improve without a paid re-analysis. Nothing is deleted or
 * written back: failing terms get `hidden: true`.
 *
 * phraseShapeReason is the JS twin of engine/internal/nlp/phrase_gate.go.
 * Keep the word lists in sync with that file.
 */
const { stem } = require('./stemmer');
const { effectiveTargetWords } = require('../config/wordTarget');
const { analysisInputsOf, sameAnalysisInputs } = require('./analysisErrors');

const VERBS = [
  'ensure', 'include', 'understand', 'define', 'specify', 'provide', 'allow',
  'enable', 'require', 'explain', 'describe', 'determine', 'identify',
  'contain', 'consist', 'involve', 'become', 'achieve', 'maintain',
  'establish', 'clarify', 'avoid', 'prevent', 'depend', 'refer', 'tend',
  'occur', 'exist', 'deserve', 'encourage', 'recommend', 'suggest',
  'consider', 'decide', 'expect', 'assume', 'believe', 'receive', 'choose',
  'prefer', 'bring', 'happen', 'appear', 'improve', 'reduce', 'optimize',
  'communicate', 'inform', 'outperform', 'streamline', 'simplify',
];

const LEADING_OK = new Set([
  'define', 'understand', 'choose', 'avoid', 'prevent', 'identify', 'explain',
  'describe', 'achieve', 'maintain', 'establish', 'improve', 'reduce',
  'optimize', 'simplify', 'streamline',
  // Review: verb + object intents and software/finance terms.
  'enable', 'become', 'receive', 'allow', 'provide', 'assume', 'bring',
  'refer', 'determine', 'communicate',
]);

// Third-person forms that are also names or keywords ("sql exists").
const PREDICATE_OK = new Set(['exists', 'depends']);

// Function words a phrase cannot END on ("benefits of", "guide to").
const DANGLING_TAIL = new Set([
  'of', 'for', 'with', 'the', 'an', 'and', 'or', 'but', 'from', 'than', 'as',
  'into', 'your', 'their', 'our', 'its', 'to', 'is', 'are', 'that', 'which',
]);
const QUESTION_WORDS = new Set(['how', 'what', 'where', 'when', 'who', 'why', 'which']);

const INFLECTED_STOP_VERBS = new Set([
  'helps', 'helped', 'keeps', 'kept', 'lets', 'tried', 'asks',
  'seems', 'seemed', 'begins', 'began',
  'thinks', 'knows', 'says', 'sees', 'gives', 'comes', 'goes',
  'showed', 'looked',
]);

const ADVERBS = new Set([
  'clearly', 'simply', 'automatically', 'instantly', 'effectively',
  'efficiently', 'properly', 'carefully', 'typically', 'usually', 'actually',
  'basically', 'essentially', 'especially', 'particularly', 'specifically',
  'really', 'truly', 'completely', 'entirely', 'significantly', 'greatly',
  'successfully', 'consistently', 'constantly', 'regularly', 'ultimately',
  'probably', 'possibly', 'certainly', 'definitely', 'obviously',
  'accordingly', 'additionally', 'alternatively', 'similarly', 'likewise',
  'mainly', 'largely', 'merely', 'relatively', 'increasingly', 'thoroughly',
  'accurately', 'correctly', 'briefly', 'explicitly', 'seamlessly',
  'simultaneously', 'primarily', 'ideally', 'also', 'often', 'therefore',
]);

// Edge lists from engine/internal/nlp/tfidf.go (trailingJunkWords / leadingJunkWords).
const TRAILING_JUNK = new Set([
  'using', 'yes', 'no', 'generate', 'generates', 'generating', 'create',
  'creates', 'creating', 'make', 'makes', 'making', 'supports', 'builds',
  'provides', 'offers', 'includes', 'allows', 'helps', 'ensures', 'enables',
  'gives', 'lets', 'adapts', 'designed', 'condense', 'condenses', 'started',
  'built',
]);
const LEADING_JUNK = new Set([
  'yes', 'no', 'using', 'automatically', 'instantly', 'easily', 'simply',
  'also', 'really', 'very', 'started', 'starts', 'gets', 'provides', 'asked',
  'quickly',
]);

function thirdPerson(v) {
  const n = v.length;
  if (n > 1 && v[n - 1] === 'y' && !'aeiou'.includes(v[n - 2])) return `${v.slice(0, -1)}ies`;
  if (/(s|x|z|ch|sh)$/.test(v)) return `${v}es`;
  return `${v}s`;
}

const VERB_BASE = new Set(VERBS);
const VERB_S = new Set(VERBS.map(thirdPerson));

function gateWords(text) {
  return String(text || '')
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/^[.,;:!?"'()[\]]+|[.,;:!?"'()[\]]+$/g, ''))
    .filter(Boolean);
}

/** A word that reads as a plural noun, the subject of a clipped clause. */
function pluralLooking(w) {
  return w.length >= 4 && w.endsWith('s') && !/(ss|us|sis)$/.test(w);
}

/** True when the language is English, or unknown and the text is plain ASCII. */
function englishRulesApply(lang, text) {
  const l = String(lang || '').trim().toLowerCase().slice(0, 2);
  if (l) return l === 'en';
  // eslint-disable-next-line no-control-regex
  return /^[\x00-\x7F]*$/.test(String(text || ''));
}

/** Term is the keyword or a contiguous run of its words (compared on stems). */
function isKeywordSubPhrase(term, keyword) {
  const tw = gateWords(term).map(stem);
  const kw = gateWords(keyword).map(stem);
  if (tw.length === 0 || tw.length > kw.length) return false;
  for (let i = 0; i + tw.length <= kw.length; i++) {
    let match = true;
    for (let j = 0; j < tw.length; j++) {
      if (kw[i + j] !== tw[j]) { match = false; break; }
    }
    if (match) return true;
  }
  return false;
}

/** An "-ized"/"-ised" word of 7+ bytes: it modifies a noun, so a phrase cannot
 *  end on it. Twin of engine phrase_gate.go danglingParticiple. */
function danglingParticiple(w) {
  return Buffer.byteLength(w, 'utf8') >= 7 && /(ized|ised)$/.test(w);
}

// CE10 Major 4: words that join two parts of a phrase. A term that starts
// or ends on one is a cut ("ai flashcards vs", "vs traditional", "with ai"),
// even when it is a run of the keyword's words. Particles that open or close
// real terms ("to do list", "on page seo", "log in", "vitamin a") are not
// in the lists. Twins of engine phrase_gate.go phraseGateLeadConnectors and
// phraseGateTailConnectors: keep the lists in sync.
const LEAD_CONNECTORS = new Set([
  'vs', 'versus', 'and', 'or', 'of', 'with', 'than', 'as', 'but', 'for', 'the', 'via',
]);
// "near" is what is left of "near me" ("lawyers near").
const TAIL_CONNECTORS = new Set([...DANGLING_TAIL, 'vs', 'versus', 'via', 'near']);
const COMPARISON_WORDS = new Set(['vs', 'versus']);
// CE10 T-lows: a term that opens on one of these is a cut even when a
// target keyword starts or ends with it ("vs traditional flashcards", "and
// pepper", "of meditation"). Other lead connectors pass on a real keyword
// edge ("the ordinary" for "the ordinary niacinamide", "for sale" for "homes
// for sale"). Twin of phrase_gate.go phraseGateHardLeadConnectors.
const HARD_LEAD_CONNECTORS = new Set(['vs', 'versus', 'and', 'or', 'of']);

/** The words are a real prefix or suffix of the keyword's words. */
function keywordEdgeRun(words, keyword) {
  const kw = gateWords(keyword);
  const n = words.length;
  if (n === 0 || n >= kw.length) return false;
  const same = (off) => words.every((w, i) => kw[off + i] === w);
  return same(0) || same(kw.length - n);
}

/** Every non-empty target keyword: the primary, then the secondaries. */
function gateKeywords(keyword, secondaries) {
  return [keyword, ...(Array.isArray(secondaries) ? secondaries : [])].filter((k) => k && String(k).trim());
}

// CE10 Major 4: page furniture and calls to action lifted from competitor
// landing pages ("paste text", "start free", "free account", "user
// testimonials"). Never words an article should aim for. "Log in" and
// "sign up" stay: software articles explain them. Twin of engine
// phrase_gate.go ctaPhrases / ctaLeads: keep the lists in sync.
const CTA_PHRASES = new Set([
  'paste text', 'paste your text', 'start free', 'start for free', 'free account',
  'create account', 'create an account', 'create free account', 'create a free account',
  'sign up free', 'sign up for free', 'get started', 'get started free', 'get started for free', 'start now', 'try free',
  'try now', 'try it now', 'learn more', 'read more', 'click here', 'free trial',
  'start free trial', 'no credit card', 'credit card required', 'no credit card required',
  'cancel anytime', 'book a demo', 'request a demo', 'contact us', 'privacy policy',
  'terms of service', 'terms of use', 'cookie policy', 'all rights reserved',
  'download now', 'buy now', 'join free', 'free forever', 'money back guarantee',
  // CE10 review: "customer reviews" and "user reviews" are not here. Review
  // and "best X" articles cite them as sources, so they are real terms.
  'testimonials', 'user testimonials', 'customer testimonials',
  'what our users say', 'what our customers say',
]);
const CTA_WORDS = new Set(['testimonial', 'testimonials']);

/**
 * CE10 Major 4: why a term is a cut phrase or a call to action, or ''.
 * Runs before the keyword exemption: "ai flashcards vs" is a run of the
 * keyword "ai flashcards vs traditional flashcards" and still a fragment. The
 * whole keyword always passes, and a call to action the keyword names
 * ("free trial" for "free trial software") passes. CE10 T-lows: every target
 * keyword counts (primary and secondaries), and a lead connector other than
 * vs/versus/and/or/of passes on a real keyword edge ("the ordinary").
 */
function fragmentOrCtaReason(words, keyword, secondaries) {
  const keywords = gateKeywords(keyword, secondaries);
  const joined = words.join(' ');
  if (keywords.some((k) => joined === gateWords(k).join(' '))) return '';
  if (LEAD_CONNECTORS.has(words[0])
    && (HARD_LEAD_CONNECTORS.has(words[0]) || !keywords.some((k) => keywordEdgeRun(words, k)))) return 'connector_edge';
  if (TAIL_CONNECTORS.has(words[words.length - 1]) && !QUESTION_WORDS.has(words[0])) return 'connector_edge';
  if (keyword && words.some((w) => COMPARISON_WORDS.has(w)) && isKeywordSubPhrase(joined, keyword)) return 'partial_comparison';
  if (ctaTerm(words, keywords)) return 'call_to_action';
  return '';
}

/**
 * CE10: a call to action or page-furniture term no target keyword names.
 * CE10 review: an article about testimonials ("customer testimonial
 * examples") keeps its testimonial terms, the single word included.
 * `keywords` is every target keyword (CE10 T-lows: secondaries too).
 */
function ctaTerm(words, keywords) {
  const joined = words.join(' ');
  const hasCtaWord = words.some((w) => CTA_WORDS.has(w));
  if (!CTA_PHRASES.has(joined) && !hasCtaWord) return false;
  for (const k of keywords) {
    if (String(k).toLowerCase().includes(joined)) return false;
    if (hasCtaWord && gateWords(k).some((w) => CTA_WORDS.has(w))) return false;
  }
  return true;
}

/**
 * Why a term is not a recommendable phrase, or '' when it passes.
 * English only: every other language (Thai, Korean, ...) always passes.
 * `secondaries` (optional) are the other target keywords: they exempt a
 * call to action they name and a connector-led keyword edge (CE10 T-lows).
 */
function phraseShapeReason(term, lang, keyword, secondaries) {
  if (!englishRulesApply(lang, term)) return '';
  const words = gateWords(term);
  if (words.length === 1 && ctaTerm(words, gateKeywords(keyword, secondaries))) return 'call_to_action';
  if (words.length < 2) return '';
  const cut = fragmentOrCtaReason(words, keyword, secondaries);
  if (cut) return cut;
  if (keyword && isKeywordSubPhrase(term, keyword)) return '';
  const last = words.length - 1;
  if (LEADING_JUNK.has(words[0]) || TRAILING_JUNK.has(words[last])) return 'junk_edge';
  if (DANGLING_TAIL.has(words[last]) && !QUESTION_WORDS.has(words[0])) return 'dangling_edge';
  if (ADVERBS.has(words[0]) || ADVERBS.has(words[last])) return 'adverb_edge';
  // QA R10: "create customized", "store optimized": cut before the noun.
  if (danglingParticiple(words[last])) return 'dangling_modifier';
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (INFLECTED_STOP_VERBS.has(w)) return 'clipped_predicate';
    if (VERB_S.has(w) && !PREDICATE_OK.has(w)) return 'clipped_predicate';
    if (VERB_BASE.has(w)) {
      if (i === 0) {
        if (!LEADING_OK.has(w)) return 'clipped_instruction';
        continue;
      }
      // A base verb after a plural noun is a clipped clause ("briefs
      // ensure"); after anything else it is an infinitive or a compound
      // ("how to define goals", "map reduce"): keep.
      if (pluralLooking(words[i - 1])) return 'clipped_clause';
    }
  }
  return '';
}

function isPhraseShaped(term, lang, keyword, secondaries) {
  return phraseShapeReason(term, lang, keyword, secondaries) === '';
}

// QA R12: "store customer", "use crm". A generic verb followed by one bare
// singular noun is a clause cut before its head noun ("store customer data",
// "use crm software"). The verbs are noun homographs ("store brand", "use
// case"), so the shape alone proves nothing: the term is a fragment only
// when the same term list shows that noun leading into more words
// ("customer data", "best crm for small business"). This is a rule over the
// whole list, so it is not part of phraseShapeReason. The keyword, its
// sub-phrases and the set compounds below always pass. English only.
// Twin of engine/internal/nlp/phrase_gate.go ClippedVerbObject: keep the
// two word lists in sync.
const CLIPPED_OBJECT_VERBS = new Set(['use', 'store']);
const CLIPPED_OBJECT_COMPOUNDS = new Set([
  'use case', 'use tax', 'use value', 'use permit',
  'store brand', 'store manager', 'store owner', 'store locator',
  'store credit', 'store card', 'store front', 'store policy',
  'store design', 'store layout', 'store page', 'store name', 'store app',
  'store number', 'store location', 'store staff', 'store employee',
  'store associate', 'store clerk', 'store level', 'store traffic',
  'store pickup', 'store visit', 'store inventory', 'store window',
  'store shelf', 'store display', 'store management', 'store experience',
  'store revenue', 'store performance', 'store theme', 'store builder',
  'store url', 'store link', 'store listing', 'store setup', 'store review',
  'store rating',
]);
// Mass nouns are a complete object on their own ("store data", "use
// software"), so a verb before one is a real phrase, not a clipped one.
const CLIPPED_OBJECT_MASS_NOUNS = new Set([
  'data', 'information', 'content', 'inventory', 'energy', 'food', 'water',
  'money', 'media', 'software', 'equipment', 'merchandise', 'stock',
  'feedback', 'knowledge', 'code', 'documentation', 'ai', 'technology',
  'automation', 'email', 'video', 'audio', 'text',
]);

/**
 * True when a two-word term is a verb plus a noun cut off before its head
 * noun, judged against the other terms of the same list (strings; the target
 * keywords belong in it too).
 */
function clippedVerbObject(term, lang, keyword, allTerms) {
  if (!englishRulesApply(lang, term)) return false;
  const words = gateWords(term);
  if (words.length !== 2 || !CLIPPED_OBJECT_VERBS.has(words[0])) return false;
  const noun = words[1];
  if (pluralLooking(noun) || CLIPPED_OBJECT_MASS_NOUNS.has(noun) || CLIPPED_OBJECT_COMPOUNDS.has(`${words[0]} ${noun}`)) return false;
  if (keyword && isKeywordSubPhrase(term, keyword)) return false;
  for (const other of Array.isArray(allTerms) ? allTerms : []) {
    const ow = gateWords(other);
    // The noun followed by at least one more word. The term itself never
    // counts: its noun is its last word.
    for (let i = 0; i + 1 < ow.length; i++) {
      if (ow[i] === noun) return true;
    }
  }
  return false;
}

// QA R5 B41: twin of engine/internal/nlp/tfidf.go HasPageTextModifier, with
// the same word lists (keep them in sync). A term mined from page text whose
// last word is a query-only tail ("… thing", "… pdf", "… course", "… jobs")
// is a search query, not words an article should use. The engine applies the
// rule at analysis time only, so analyses stored before it (18-21 Nov) still
// served "… thing", "… pdf", "… book", "… course". This is the NARROW
// page-text rule (review round 1): the engine's full query rule (template,
// example, free, near me) stays on People Also Ask and related searches,
// which are never re-filtered here. tests/fixtures/searchModifier/cases.json
// ("page" column) is run by both.
const PAGE_TEXT_MODIFIER_WORDS = new Set([
  'pdf', 'pdfs', 'ebook', 'ebooks', 'book', 'books',
  'course', 'courses', 'download', 'downloads',
  'reddit', 'youtube', 'quizlet',
  'thing', 'things', 'stuff',
  'agency', 'agencies', 'company', 'companies',
  'job', 'jobs', 'salary', 'salaries',
]);
const MODIFIER_COMPOUND_EXCEPTIONS = new Set([
  'gluten free', 'sugar free', 'dairy free', 'fat free',
  'lactose free', 'caffeine free', 'alcohol free',
  'tax free', 'duty free', 'toll free', 'hands free',
  'cruelty free', 'smoke free', 'interest free',
  'free radical', 'free radicals', 'free trade',
  'free speech', 'free market', 'free will',
  'free throw', 'free throws', 'free range',
  'free weights', 'free software', 'free fall',
  'free verse', 'free kick', 'free agency', 'free agent',
  'golf course', 'main course', 'crash course',
  'obstacle course', 'blood sample',
  'space agency', 'news agency', 'government agency',
  'federal agency', 'intelligence agency', 'environmental agency',
  'insurance company', 'holding company', 'parent company',
  'public company', 'private company', 'shell company',
  'of things',
  'job description', 'job interview',
]);

const MODIFIER_TRIM = /^[.,;:!?"'()]+|[.,;:!?"'()]+$/g;

/** Every word of the keywords, singular and plural (course/courses, agency/agencies). */
function modifierExemptions(keywords) {
  const exempt = new Set();
  for (const keyword of keywords) {
    for (const raw of String(keyword || '').toLowerCase().split(/[\s-]+/)) {
      const w = raw.replace(MODIFIER_TRIM, '');
      if (!w) continue;
      exempt.add(w);
      exempt.add(`${w}s`);
      if (w.length > 1 && w.endsWith('s')) exempt.add(w.slice(0, -1));
      if (w.length > 2 && w.endsWith('y')) exempt.add(`${w.slice(0, -1)}ies`);
      if (w.length > 3 && w.endsWith('ies')) exempt.add(`${w.slice(0, -3)}y`);
    }
  }
  return exempt;
}

/**
 * True when a page-text term of two words or more ends in a query-only
 * word. Words of every target keyword (primary and secondaries) are exempt.
 */
function hasPageTextModifier(term, lang, keywords) {
  if (!englishRulesApply(lang, term)) return false;
  const words = String(term || '').toLowerCase().split(/\s+/).filter(Boolean).map((w) => w.replace(MODIFIER_TRIM, ''));
  const n = words.length;
  if (n < 2 || !PAGE_TEXT_MODIFIER_WORDS.has(words[n - 1])) return false;
  if (modifierExemptions(keywords || []).has(words[n - 1])) return false;
  return !MODIFIER_COMPOUND_EXCEPTIONS.has(`${words[n - 2]} ${words[n - 1]}`);
}

// QA R5 B128: twin of engine/internal/crawler/chrome.go (IsChromeHeading,
// StripSiteName), same lists and rules (keep them in sync). Competitor
// outlines stored before the engine cleaned them keep "See also",
// "References", "Most popular pages", "GET STARTED WITH …", "303K", plan
// names, and titles end in "- Wikipedia". Both rules read the article's
// target keywords (review round 1): "Tags" is a section of "wordpress
// categories vs tags", plan names are sections of "notion pricing".
// tests/fixtures/competitorChrome/cases.json is run by both.
const CHROME_HEADING_TEXTS = new Set([
  'see also', 'references', 'reference', 'external links',
  'external link', 'contents', 'table of contents',
  'navigation menu', 'navigation', 'notes', 'footnotes',
  'further reading', 'bibliography', 'sources', 'citations',
  'works cited', 'notes and references', 'references and notes',
  'related', 'related articles', 'related posts', 'related content',
  'related reading', 'related resources', 'related stories',
  'related guides', 'related topics', 'you may also like',
  'you might also like', 'recommended for you', 'recommended reading',
  'recommended articles', 'recommended posts', 'more articles',
  'more posts', 'more stories', 'recent posts', 'latest posts',
  'latest articles', 'latest news', 'popular posts',
  'popular articles', 'most popular', 'most read', 'trending',
  'trending now', "editor's picks", "editors' picks", 'editor’s picks',
  'share', 'share this', 'share this post', 'share this article',
  'share this page', 'comments', 'comment', 'leave a comment',
  'leave a reply', 'join the conversation', 'join the discussion',
  'subscribe', 'newsletter', 'subscribe to our newsletter',
  'sign up for our newsletter', 'join our newsletter', 'stay in the loop',
  'stay updated', 'follow us', 'connect with us',
  // QA R10: more newsletter and footer boxes.
  'stay up to date', 'stay up-to-date', 'stay informed', 'stay connected',
  'sign up for updates', 'join our mailing list', 'join the newsletter',
  'get the latest', 'post navigation', 'footer',
  'about the author', 'about the authors', 'about the writer',
  'author', 'authors', 'written by', 'author bio',
  'tags', 'categories', 'filed under',
  'advertisement', 'sponsored', 'sponsored content',
  'ready to get started', 'get in touch', 'contact us',
  'siehe auch', 'einzelnachweise', 'weblinks', 'literatur',
  'anmerkungen', 'inhaltsverzeichnis',
  'voir aussi', 'références', 'liens externes', 'notes et références',
  'bibliographie', 'sommaire', 'articles connexes',
  'véase también', 'referencias', 'enlaces externos', 'bibliografía',
  'ver também', 'referências', 'ligações externas', 'bibliografia',
  'voci correlate', 'collegamenti esterni',
  'zie ook', 'externe links', 'referenties', 'bronnen',
  'ดูเพิ่ม', 'อ้างอิง', 'แหล่งข้อมูลอื่น', 'เนื้อหา',
  '같이 보기', '각주', '참고 문헌', '외부 링크', '목차', '참고 자료',
]);
const CHROME_HEADING_PREFIXES = [
  'most popular ', 'you may also like', 'you might also like', 'you may also be interested',
  'more from ', 'recommended for you', 'share this ', 'about the author',
  'subscribe to ', 'sign up for our ', 'join our newsletter',
  'stay up to date with our ', 'stay up-to-date with our ',
  'start your free trial', 'start a free trial', 'start free trial', 'start your trial',
  'book a demo', 'request a demo', 'schedule a demo', 'get a demo', 'get a free demo',
  'talk to an expert', 'talk to sales', 'contact sales', 'try it free', 'try it for free', 'try for free',
];
const CTA_TAILS = [' today', ' now', ' free', ' for free'];
const PLAN_NAME_HEADINGS = new Set([
  'starter', 'basic', 'standard', 'pro', 'premium',
  'plus', 'business', 'enterprise', 'team', 'teams',
  'growth', 'professional', 'advanced', 'ultimate',
  'essential', 'essentials', 'lite', 'personal',
  'individual', 'agency', 'unlimited', 'free',
]);
// Plan names are sections when a keyword asks about pricing.
const PRICING_INTENT_WORDS = new Set([
  'price', 'prices', 'pricing', 'plan', 'plans', 'cost', 'costs', 'tier', 'tiers',
  'subscription', 'subscriptions', 'vs', 'versus',
]);
// Look like stat counters, but name retirement accounts.
const ACCOUNT_NAME_HEADINGS = new Set(['401k', '403b', '457b']);
const STAT_HEADING_RE = /^\d[\d.,]*\s*(%|[kmb]|bn|mm|x|×)?(\s*\/\s*\d[\d.,]*)?$/;
const YEAR_HEADING_RE = /^(19|20)\d\d$/;
const LEADING_NUMBER_RE = /^\d{1,2}[.)]\s+/;
// QA R11: demo and trial offers ("Get Your Free Demo", "Start your 14-day
// free trial today"); group 1 is the offer word, kept when a keyword names it.
const CTA_OFFER_RE = /^(?:get|book|request|schedule|claim|start|try|watch|see|take) (?:a |an |your |my |our |the )?(?:(?:free|personalized|personalised|live|custom|quick|instant|no-obligation|\d+[- ]day) )*(demo|trial)s?(?:$| today| now| free| for free| with .*| of .*)/;
// QA R11: social-proof banners ("Trusted by over 306,000 customers in 135+
// countries", "Join thousands of marketers"). "Used by", "backed by" and
// "join" need a count of people ("Join 2 tables in SQL" stays). Same rule as
// the engine's socialProofRe; SOCIAL_PROOF_CROWD is its socialProofCrowd.
const SOCIAL_PROOF_CROWD = String.raw`(?:customers|clients|users|companies|businesses|teams|brands|marketers|people|organizations|organisations|professionals|members|subscribers|readers|agencies|sellers|developers|creators|founders|students|learners|writers)\b`;
const SOCIAL_PROOF_RE = new RegExp(
  String.raw`^(?:(?:trusted|loved|chosen|relied on) by (?:over |more than |nearly |almost )?(?:\d|thousands|millions|the world|leading|top |industry|teams|companies|brands|businesses|customers|marketers)`
  + String.raw`|(?:(?:used|backed) by|join) (?:over |more than |nearly |almost )?(?:the world(?:'|’)s |(?:thousands|millions|hundreds) of (?:[^ ]+ )?${SOCIAL_PROOF_CROWD}`
  + String.raw`|\d[\d,.]*(?: ?(?:k|m|million|thousand))?\+? (?:[^ ]+ )?${SOCIAL_PROOF_CROWD}))`,
);
// RE2's \s is ASCII whitespace; [\t\n\f\r ] keeps this identical to the engine.
const TITLE_SEPARATOR = '[\\t\\n\\f\\r ]+(?:[|·•]|::|-{1,2}|–|—)[\\t\\n\\f\\r ]+';
const GENERIC_HOST_LABELS = new Set([
  'www', 'm', 'amp', 'en', 'blog', 'blogs',
  'docs', 'help', 'support', 'developers', 'developer',
  'news', 'shop', 'store', 'app', 'web',
  'com', 'org', 'net', 'co', 'gov', 'edu', 'ac',
]);
const GENERIC_SITE_SECTIONS = new Set([
  'blog', 'docs', 'documentation', 'help', 'help center',
  'support', 'knowledge base', 'news', 'resources',
  'learn', 'academy', 'home',
]);

function normalizeHeading(h) {
  const s = String(h || '').split(/\s+/).filter(Boolean).join(' ').toLowerCase().replace(LEADING_NUMBER_RE, '');
  return s.replace(/^[^\p{L}\p{Nd}\p{M}]+|[^\p{L}\p{Nd}\p{M}]+$/gu, '');
}

/** Lowercased words of text (letters, digits, marks), as the engine splits them. */
function headingWords(text) {
  return String(text || '').toLowerCase().split(/[^\p{L}\p{Nd}\p{M}]+/u).filter(Boolean);
}

/** Every word of the target keywords, singular and plural. */
function keywordWords(keywords) {
  const out = new Set();
  for (const k of keywords || []) {
    for (const w of headingWords(k)) {
      out.add(w);
      out.add(`${w}s`);
      out.add(w.endsWith('s') ? w.slice(0, -1) : w);
      if (w.endsWith('y')) out.add(`${w.slice(0, -1)}ies`);
      if (w.endsWith('ies')) out.add(`${w.slice(0, -3)}y`);
    }
  }
  return out;
}

function allKeywordWords(text, kw) {
  const words = headingWords(text);
  return words.length > 0 && kw.size > 0 && words.every((w) => kw.has(w));
}

/**
 * A heading that labels page furniture, not a section of an article on the
 * given target keywords. A heading made only of keyword words is the topic.
 */
function isChromeHeading(heading, keywords) {
  const s = normalizeHeading(heading);
  if (!s) return false;
  const kw = keywordWords(keywords);
  if (allKeywordWords(s, kw)) return false;
  if (CHROME_HEADING_TEXTS.has(s)) return true;
  if (PLAN_NAME_HEADINGS.has(s) && ![...PRICING_INTENT_WORDS].some((w) => kw.has(w))) return true;
  if (STAT_HEADING_RE.test(s) && !YEAR_HEADING_RE.test(s) && !ACCOUNT_NAME_HEADINGS.has(s)) return true;
  if (CHROME_HEADING_PREFIXES.some((p) => s.startsWith(p) && !allKeywordWords(p, kw))) return true;
  for (const lead of ['get started', 'try ']) {
    if (s.startsWith(lead) && !allKeywordWords(lead, kw) && CTA_TAILS.some((t) => s.endsWith(t))) return true;
  }
  const offer = CTA_OFFER_RE.exec(s);
  if (offer && !kw.has(offer[1])) return true;
  return SOCIAL_PROOF_RE.test(s);
}

function siteLabels(pageUrl) {
  let host;
  try {
    host = new URL(String(pageUrl || '').trim()).hostname.toLowerCase();
  } catch (_) {
    return [];
  }
  const parts = host.split('.');
  if (parts.length < 2) return [];
  return parts.slice(0, -1) // the last label is the TLD
    .filter((p) => [...p].length >= 3 && !GENERIC_HOST_LABELS.has(p))
    .map((p) => p.replace(/-/g, ''));
}

function namesSite(segment, labels) {
  const seg = String(segment || '').toLowerCase().replace(/[^\p{L}\p{Nd}]/gu, '');
  if (!seg) return false;
  // Lengths in UTF-8 bytes, as the engine compares them.
  const bytes = (s) => Buffer.byteLength(s, 'utf8');
  return labels.some((l) => seg === l || (bytes(l) >= 4 && seg.includes(l)) || (bytes(seg) >= 4 && l.includes(seg)));
}

const wordsOf = (s) => String(s || '').split(/\s+/).filter(Boolean);

const segmentsOf = (s) => String(s || '').split(new RegExp(TITLE_SEPARATOR));
const namesSiteSomewhere = (text, labels) => segmentsOf(text).some((seg) => namesSite(seg, labels));
const alnumLower = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{Nd}]/gu, '');

/** The text names the site in a segment or a word. */
function mentionsSite(text, labels) {
  return namesSiteSomewhere(text, labels) || headingWords(text).some((w) => labels.includes(alnumLower(w)));
}

/** A word of a target keyword is the site's name ("obsidian" on obsidian.md). */
function keywordNamesSite(keywords, labels) {
  return (keywords || []).some((k) => headingWords(k).some((w) => labels.includes(alnumLower(w))));
}

// A site's root page, or a language root ("/en-us/"): its title names the product.
const LOCALE_ROOT_RE = /^[a-z]{2}([-_][a-z]{2,4})?$/;
function isHomePage(pageUrl) {
  let u;
  try {
    u = new URL(String(pageUrl || '').trim());
  } catch (_) {
    return false;
  }
  if (!u.hostname) return false;
  const p = u.pathname.replace(/^\/+|\/+$/g, '');
  return p === '' || (!p.includes('/') && LOCALE_ROOT_RE.test(p.toLowerCase()));
}

/** One stripping pass: site-name and section suffixes, then (when none went) a site-name prefix. */
function stripSiteSegment(input, labels, brandTargeted) {
  let t = input;
  // A targeted brand goes only when the rest of the title still names it.
  const keepBrand = (rest) => brandTargeted && !mentionsSite(rest, labels);
  let stripped = false;
  for (let i = 0; i < 4; i++) {
    const seps = [...t.matchAll(new RegExp(TITLE_SEPARATOR, 'g'))];
    if (seps.length === 0) break;
    const last = seps[seps.length - 1];
    const head = t.slice(0, last.index).trim();
    const tail = t.slice(last.index + last[0].length).trim();
    if (wordsOf(head).length < 2 && [...head].length < 8) break;
    const brand = namesSite(tail, labels) && !keepBrand(head);
    const section = GENERIC_SITE_SECTIONS.has(tail.toLowerCase()) && (stripped || namesSiteSomewhere(head, labels));
    if (!brand && !section) break;
    t = head;
    stripped = true;
  }
  if (!stripped) {
    const sep = t.match(new RegExp(TITLE_SEPARATOR));
    if (sep) {
      const head = t.slice(0, sep.index).trim();
      const rest = t.slice(sep.index + sep[0].length).trim();
      if (namesSite(head, labels) && wordsOf(rest).length >= 2 && !keepBrand(rest)) t = rest;
    }
  }
  return t;
}

/**
 * The title without the site's name: "X - Wikipedia" -> "X". Never shorter
 * than two words. A home page keeps its whole title, and so does a brand a
 * target keyword names when the rest does not name it. Stripping twice
 * changes nothing (the engine strips the titles it stores).
 */
function stripSiteName(title, pageUrl, keywords) {
  let t = String(title || '').trim();
  const labels = siteLabels(pageUrl);
  if (!t || labels.length === 0 || isHomePage(pageUrl)) return t;
  const brandTargeted = keywordNamesSite(keywords, labels);
  for (;;) {
    const next = stripSiteSegment(t, labels, brandTargeted);
    if (next === t) return t;
    t = next; // strictly shorter, so the loop ends
  }
}

/** One stored competitor page with its outline and title cleaned for the target keywords. */
function cleanCompetitorPage(raw, keywords) {
  const p = raw && typeof raw.toObject === 'function' ? raw.toObject() : { ...raw };
  const clean = (list) => (Array.isArray(list) ? list.filter((h) => !isChromeHeading(h, keywords)) : list);
  return { ...p, title: stripSiteName(p.title, p.url, keywords), h2s: clean(p.h2s), h3s: clean(p.h3s), h4s: clean(p.h4s) };
}

// The engine's targetPages rule: under 300 words or a quarter of the median
// length is a thin page (a gated teaser, a failed scrape), unless short pages
// are the norm (median under 300). The engine takes the median over the whole
// crawl; here only the stored top 5 are left, so this is used only for
// analyses stored before the engine applied the rule (see servedCompetitorPages).
const MIN_BENCHMARK_WORDS = 300;
function withoutThinPages(pages) {
  const words = pages.map((p) => Number(p && p.wordCount) || 0).sort((a, b) => a - b);
  if (words.length === 0) return pages;
  const mid = Math.floor(words.length / 2);
  const median = words.length % 2 === 1 ? words[mid] : Math.floor((words[mid - 1] + words[mid]) / 2);
  if (median < MIN_BENCHMARK_WORDS) return pages;
  const floor = Math.max(MIN_BENCHMARK_WORDS, Math.floor(median / 4));
  return pages.filter((p) => (Number(p && p.wordCount) || 0) >= floor);
}

/**
 * QA R5 B128: the competitor pages as they should be served: chrome headings
 * removed and titles without the site name (for the article's target
 * keywords), and thin pages left out. The stored document is never changed.
 * Pages the engine chose after its own thin-page screen (thinScreened, over
 * the whole crawl) are not screened again by the stored top 5's median
 * (review round 1): that could drop a page the AI outline was built from.
 */
function servedCompetitorPages(content) {
  const pages = Array.isArray(content && content.competitorPages) ? content.competitorPages.filter(Boolean) : [];
  const keywords = targetKeywordList(content);
  const cleaned = pages.map((p) => cleanCompetitorPage(p, keywords));
  return cleaned.some((p) => p.thinScreened === true) ? cleaned : withoutThinPages(cleaned);
}

// QA B77: same constant and formula as engine TopicTermCeiling.
const TOPIC_TERM_DENSITY = 0.04;
function topicTermCeiling(wordTarget, termWords) {
  const target = wordTarget > 0 ? wordTarget : 1500;
  const n = Math.max(termWords || 1, 1);
  return Math.max(Math.ceil((target * TOPIC_TERM_DENSITY) / n), 8);
}

// QA B21: no article needs more than one H2/H3 per 150 words.
const WORDS_PER_HEADING_FLOOR = 150;

/** Clamp heading targets to a density the word target can hold. */
function clampHeadingTargets(avgH2, avgH3, wordTarget) {
  const h2 = Number(avgH2) || 0;
  const h3 = Number(avgH3) || 0;
  if (!(wordTarget > 0) || h2 + h3 <= 0) return { avgH2Count: h2, avgH3Count: h3 };
  const cap = Math.max(Math.round(wordTarget / WORDS_PER_HEADING_FLOOR), 4);
  if (h2 + h3 <= cap) return { avgH2Count: h2, avgH3Count: h3 };
  const newH2 = Math.max(Math.round((h2 / (h2 + h3)) * cap), 1);
  return { avgH2Count: newH2, avgH3Count: Math.max(cap - newH2, 0) };
}

function contentLanguage(content) {
  if (!content) return '';
  if (content.contentBrief && content.contentBrief.language) return content.contentBrief.language;
  // Same lens getBenchmark serves as `language`: an analysis stored before the
  // brief stamped a language resolves from the article's country, so a Thai or
  // German article is never judged by the English rules.
  if (content.country || content.language) {
    try {
      // eslint-disable-next-line global-require
      const code = require('../config/locales').resolveLocale(content.country, content.language).languageCode;
      if (code) return code;
    } catch (_) { /* fall through to the stored value */ }
  }
  return content.language || '';
}

function primaryKeyword(content) {
  const b = (content && content.benchmark) || {};
  if (Array.isArray(b.keywords) && b.keywords.length > 0 && b.keywords[0]) return String(b.keywords[0]);
  const tk = content && content.targetKeywords;
  if (Array.isArray(tk) && tk.length > 0 && tk[0]) return String(tk[0]);
  return (content && content.contentBrief && content.contentBrief.keyword) || '';
}

/**
 * QA R5 B114: every keyword the article targets, the analysed primary
 * first. The stored benchmark names only the primary (curateBenchmark), so
 * the secondaries come from the article's targetKeywords. Deduplicated
 * case-insensitively.
 */
function targetKeywordList(content) {
  const b = (content && content.benchmark) || {};
  const all = [
    primaryKeyword(content),
    ...(Array.isArray(b.keywords) ? b.keywords : []),
    ...(Array.isArray(content && content.targetKeywords) ? content.targetKeywords : []),
  ];
  const seen = new Set();
  const out = [];
  for (const raw of all) {
    const k = String(raw || '').trim();
    const key = k.toLowerCase();
    if (k && !seen.has(key)) {
      seen.add(key);
      out.push(k);
    }
  }
  return out;
}

/**
 * Why a stored term must not be served: a sentence fragment or (QA R5 B41)
 * a query-only tail. The article's own target keywords are never hidden,
 * and their words never make a term a query (the engine protects them the
 * same way).
 */
function hiddenTermReason(term, lang, keyword, targets, allTerms) {
  if (targets.set.has(String(term).trim().toLowerCase())) return '';
  // CE10 T-lows: every target keyword exempts a call to action it names and
  // a connector-led keyword edge, not only the primary.
  const shape = phraseShapeReason(term, lang, keyword, targets.list);
  if (shape) return shape;
  if (hasPageTextModifier(term, lang, targets.list)) return 'search_modifier';
  // QA R12: judged against the whole served list plus the target keywords.
  return clippedVerbObject(term, lang, keyword, allTerms) ? 'clipped_verb_object' : '';
}

/** Every term string of one list plus the target keywords (QA R12). */
function termStrings(terms, targets) {
  const out = [];
  for (const t of Array.isArray(terms) ? terms : []) {
    if (t && typeof t.term === 'string' && t.term) out.push(t.term);
  }
  return out.concat(targets.list);
}

function targetSet(content) {
  const list = targetKeywordList(content);
  return { list, set: new Set(list.map((k) => k.toLowerCase())) };
}

// CE10 Thai: languages written in a non-Latin script. A Latin-only term
// ("quiz generator", "artificial intelligence") in such an article is a word
// the writer cannot use naturally, unless every competitor page uses it (a
// brand or product name) or a target keyword holds it.
const NON_LATIN_LANGS = new Set([
  'th', 'lo', 'km', 'my', 'zh', 'ja', 'ko', 'ru', 'uk', 'bg', 'sr', 'mk', 'be',
  'ar', 'he', 'fa', 'ur', 'hi', 'bn', 'ta', 'te', 'mr', 'gu', 'kn', 'ml', 'pa',
  'si', 'ne', 'el', 'ka', 'hy', 'am',
]);
const LATIN_ONLY_RE = /^[\p{Script=Latin}\p{Nd}\s\-'’.&+/]+$/u;
const HAS_LATIN_RE = /\p{Script=Latin}/u;

/** True when a Latin-only term is foreign to a non-Latin-script article. */
function foreignScriptTerm(t, lang, targets, pageCount) {
  const l = String(lang || '').trim().toLowerCase().slice(0, 2);
  if (!NON_LATIN_LANGS.has(l)) return false;
  const term = String(t.term || '').trim();
  if (!HAS_LATIN_RE.test(term) || !LATIN_ONLY_RE.test(term)) return false;
  const lower = term.toLowerCase();
  if (targets.list.some((k) => k.toLowerCase().includes(lower))) return false;
  const pages = Number(pageCount) || 0;
  const df = Number(t.docFrequency) || 0;
  // CE10 review: one Latin word in a Thai or Japanese article is mostly a
  // brand, product or acronym written in Latin letters ("canva", "pdf",
  // "chatgpt"). Half of the pages using it is enough. A Latin phrase
  // ("quiz generator") still needs every page.
  if (gateWords(term).length === 1) return !(pages >= 2 && df >= Math.max(2, Math.ceil(pages / 2)));
  return !(pages >= 2 && df >= pages);
}

/**
 * CE10: every target keyword is a tracked term. The engine can drop the
 * keyword from its term list (the Thai primary keyword "ai สร้างข้อสอบ" was
 * not tracked though the draft used it 17 times), so the served list adds
 * each target keyword it lacks, with a range of 1 to the topic-term ceiling.
 */
function keywordTerm(keyword, benchmark, wordTarget) {
  const max = topicTermCeiling(wordTarget, gateWords(keyword).length);
  const density = Number(benchmark.avgKeywordDensity) || 0;
  const recommended = Math.min(max, Math.max(1, Math.round((density * (wordTarget || 1500)) / 100)));
  return {
    term: keyword,
    category: 'nlp',
    count: 0,
    docFrequency: Number(benchmark.pageCount) || 0,
    prominence: 'heading',
    usageRange: { min: 1, recommended, max },
    topic: true,
    targetKeyword: true,
  };
}

/**
 * The benchmark as it should be served: a shallow copy of content.benchmark
 * with fragment and search-modifier terms flagged `hidden`, topic-term
 * ceilings raised to a finite density-based value, heading targets clamped,
 * a whole-page link count dropped as a target (QA R6 N2), and `keywords`
 * listing every target keyword (primary first). Returns null
 * when there is no benchmark. Never mutates the stored document.
 */
function servedBenchmark(content) {
  const stored = content && content.benchmark;
  if (!stored) return null;
  const benchmark = typeof stored.toObject === 'function' ? stored.toObject() : { ...stored };
  const lang = contentLanguage(content);
  const keyword = primaryKeyword(content);
  // QA R5 review (S3): a stored target outside 300 to 10,000 is no target.
  const wordTarget = effectiveTargetWords(Number(content.targetWordCount)) || Number(benchmark.avgWordCount) || 0;

  // QA R5 B114: the editor shows these, and benchmarkToContentBrief hands
  // keywords.slice(1) to the writing engine as secondaryKeywords.
  benchmark.keywords = targetKeywordList(content);
  const targets = targetSet(content);

  if (Array.isArray(benchmark.topNlpTerms)) {
    const allTerms = termStrings(benchmark.topNlpTerms, targets);
    benchmark.topNlpTerms = benchmark.topNlpTerms.map((raw) => {
      const t = raw && typeof raw.toObject === 'function' ? raw.toObject() : { ...raw };
      if (!t.term) return t;
      if (hiddenTermReason(t.term, lang, keyword, targets, allTerms) !== ''
        || (!targets.set.has(String(t.term).trim().toLowerCase()) && foreignScriptTerm(t, lang, targets, benchmark.pageCount))) {
        t.hidden = true;
        return t;
      }
      if (keyword && t.usageRange && isKeywordSubPhrase(t.term, keyword)) {
        const ceiling = topicTermCeiling(wordTarget, gateWords(t.term).length);
        if (!(t.usageRange.max >= ceiling)) {
          t.usageRange = { ...t.usageRange, max: ceiling };
          t.topic = true;
        }
      }
      return t;
    });
    // Fragments are removed from the served list (not only flagged) so an
    // editor build that predates the flag improves too. The stored document
    // keeps them, and contentBrief.terms carries the `hidden` flag.
    const visible = benchmark.topNlpTerms.filter((t) => !(t && t.hidden));
    benchmark.hiddenTermCount = benchmark.topNlpTerms.length - visible.length;
    benchmark.topNlpTerms = visible;
  }
  // CE10: every target keyword is a tracked term (keywordTerm).
  if (Array.isArray(benchmark.topNlpTerms) && benchmark.topNlpTerms.length > 0) {
    // CE10 T-lows: compared on stems, so a near-duplicate ("ai quiz
    // generators" listed, keyword "ai quiz generator") is not added twice.
    const stemKey = (s) => gateWords(s).map(stem).join(' ');
    const have = new Set(benchmark.topNlpTerms.map((t) => stemKey((t && t.term) || '')));
    const missing = [];
    for (const k of targets.list) {
      const key = stemKey(k);
      if (!key || have.has(key)) continue;
      have.add(key);
      missing.push(k);
    }
    benchmark.topNlpTerms = [...benchmark.topNlpTerms, ...missing.map((k) => keywordTerm(k, benchmark, wordTarget))];
  }

  Object.assign(benchmark, clampHeadingTargets(benchmark.avgH2Count, benchmark.avgH3Count, Number(benchmark.avgWordCount) || wordTarget));
  // QA R6 N2: an analysis stored before the engine counted body links only
  // holds the competitors' whole-page link count (navigation, footer and
  // related posts: 133 for a 1,200-word article). That is no target, and it
  // cannot be recounted without a new analysis, so it is served as "no
  // benchmark": the editor gauge and the writing engine then both use their
  // inventory fallback, min(5, links in the site's list).
  if (benchmark.linksInBody !== true) benchmark.avgInternalLinks = 0;
  return benchmark;
}

/** contentBrief with the same `hidden` flag on its terms (for the Terms panel). */
function servedContentBrief(content) {
  const stored = content && content.contentBrief;
  if (!stored) return null;
  const brief = typeof stored.toObject === 'function' ? stored.toObject() : { ...stored };
  // AI Search audit B13/D9: the engine's cost estimate is internal COGS (the
  // ledger records it). Never served, to any role.
  delete brief.pipelineCost;
  if (!Array.isArray(brief.terms)) return brief;
  const lang = contentLanguage(content);
  const keyword = primaryKeyword(content);
  const targets = targetSet(content);
  const allTerms = termStrings(brief.terms, targets);
  brief.terms = brief.terms.map((raw) => {
    const t = raw && typeof raw.toObject === 'function' ? raw.toObject() : { ...raw };
    if (t.term && hiddenTermReason(t.term, lang, keyword, targets, allTerms) !== '') t.hidden = true;
    const pageCount = content.benchmark && content.benchmark.pageCount;
    if (t.term && !targets.set.has(String(t.term).trim().toLowerCase()) && foreignScriptTerm(t, lang, targets, pageCount)) t.hidden = true;
    return t;
  });
  return brief;
}

/** Stored NLP terms that may be shown to a writer or handed to the AI. */
function visibleNlpTerms(content) {
  const b = servedBenchmark(content);
  const terms = (b && b.topNlpTerms) || [];
  // `validated` is absent on analyses stored before the flag existed: treat
  // missing as legacy and pass it through; only an explicit false is dropped.
  return terms.filter((t) => t && t.term && !t.hidden && t.validated !== false);
}

// ─── AI Search status (QA B84, AI Search audit B5/B6/C4) ───────────────────
// Backend-owned copy. Plain short sentences, no em dashes, no provider names.
const AI_SEARCH_REASONS = Object.freeze({
  ok: '',
  no_conversations: 'AI search engines returned no answers for this keyword.',
  engines_unavailable: 'We could not reach the AI search engines for this analysis. Your SEO score is not affected.',
  // QA R5 B123: no "run the analysis again" here. The editor decides which
  // control to offer from analysisRetryFree.
  failed: 'The AI answers were collected, but their phrases could not be analyzed. Your SEO score is not affected.',
  timeout: 'The AI search step took too long and was stopped. Your SEO score is not affected.',
});
const RUNNING_WITH_PREVIOUS = 'A new analysis is running. These AI search results are from the last analysis.';
const RUNNING_EMPTY = 'AI search results appear when the analysis finishes.';
const STALE_FAILED_REASON = 'The last analysis did not finish. Showing AI Search results from an earlier analysis.';
const STALE_DEGRADED_REASON = 'The last analysis could not refresh AI Search. Showing AI Search results from an earlier analysis.';
// C1 engine names and statuses; anything else is dropped from `engines`.
const AI_ENGINE_NAMES = ['chatgpt', 'gemini', 'google_aio', 'perplexity'];
const AI_ENGINE_STATUSES = ['ok', 'empty', 'error', 'rate_limited', 'timeout', 'disabled'];

/** C1-shaped engine rows only: { engine, status, answers }. */
function cleanEngineStatuses(list) {
  return (Array.isArray(list) ? Array.from(list) : [])
    .filter((e) => e && AI_ENGINE_NAMES.includes(e.engine) && AI_ENGINE_STATUSES.includes(e.status))
    .map((e) => ({ engine: e.engine, status: e.status, answers: Math.max(0, Math.floor(Number(e.answers) || 0)) }));
}
const OUTDATED_REASON = 'The keyword, country or language changed since the last analysis. Re-analyze to see AI search results for the new settings.';

/** Friendly copy for a stored AI search status ('' for ok or unknown). */
function aiSearchReason(status) {
  return Object.prototype.hasOwnProperty.call(AI_SEARCH_REASONS, status) ? AI_SEARCH_REASONS[status] : '';
}

function hasAiSearchData(content) {
  const a = content.aiAnswerAnalysis;
  if (a && Array.isArray(a.query_groups) && a.query_groups.length > 0) return true;
  return Array.isArray(content.aiConversations) && content.aiConversations.length > 0;
}

// The first analysed keyword of a row stored before analyzedInputs existed.
function legacyAnalysedKeyword(content) {
  const b = content.benchmark || {};
  const k = (Array.isArray(b.keywords) && b.keywords[0]) || (content.contentBrief && content.contentBrief.keyword) || '';
  return String(k).trim();
}

/**
 * C4: do the stored AI results belong to the article's current keyword,
 * country and language? AI Search re-trace N-B6: only the PRIMARY keyword
 * (targetKeywords[0], trimmed, lowercased) counts, because the AI search
 * sample is built from it alone; new and legacy rows now behave the same.
 * Legacy rows (no analyzedInputs) compare the first analysed keyword only.
 */
function analysedInputsMatch(content) {
  const current = analysisInputsOf(content);
  if (content.analyzedInputs) {
    return sameAnalysisInputs(current, content.analyzedInputs, { withContentType: false, primaryOnly: true });
  }
  const stored = legacyAnalysedKeyword(content).toLowerCase();
  if (!stored) return true; // nothing to compare against: never claim outdated without evidence
  return stored === (current.keywords[0] || '');
}

/**
 * The primary keyword the stored analysis (and its AI answers and fanout
 * queries) is about, trimmed and lowercased, or '' when unknown. AI Search
 * re-trace N-B2: track-keyword takes fanout prompts only from an analysis of
 * the current primary keyword.
 */
function analysedPrimaryKeyword(content) {
  if (!content) return '';
  const kws = content.analyzedInputs && Array.isArray(content.analyzedInputs.keywords)
    ? Array.from(content.analyzedInputs.keywords)
    : [];
  const first = kws.map((k) => String(k == null ? '' : k).trim().toLowerCase()).find(Boolean);
  return first || legacyAnalysedKeyword(content).toLowerCase();
}

/**
 * C4: the AI Search status for the editor, plus whether the stored AI data
 * (aiConversations, aiAnswerAnalysis) may be served with it.
 *   null        never analysed and nothing running
 *   running     pending/analyzing (previous data only for the same inputs)
 *   stale       last run failed or degraded for ai_search, earlier data served
 *   outdated    keyword, country or language changed: data withheld
 *   ok | no_conversations | engines_unavailable | failed | timeout
 *               from the stored aiSearchState (legacy rows: derived)
 */
function aiSearchView(content) {
  const make = (status, reason, serveAiData, extra = {}) => ({
    status: { status, reason, engines: extra.engines || [], analyzedFor: extra.analyzedFor || null },
    serveAiData,
  });
  if (!content) return make(null, '', true);
  // AI Search re-trace B5: serveAiData false (running for other inputs,
  // outdated) also withholds aiFormatData in getBenchmark.
  const st = content.analysisStatus;
  const running = st === 'pending' || st === 'analyzing';
  const analysed = !!content.analyzedAt || st === 'ready';
  if (!analysed && !running) return make(null, '', true);

  const state = content.aiSearchState || null;
  const engines = state ? cleanEngineStatuses(state.engines) : [];
  let analyzedFor = null;
  if (analysed) {
    const kws = content.analyzedInputs && Array.isArray(content.analyzedInputs.keywords)
      ? Array.from(content.analyzedInputs.keywords)
      : (legacyAnalysedKeyword(content) ? [legacyAnalysedKeyword(content)] : []);
    analyzedFor = { keywords: kws, at: content.analyzedAt || null };
  }
  const same = analysed && analysedInputsMatch(content);

  if (running) {
    if (!same) return make('running', RUNNING_EMPTY, false, { analyzedFor });
    const previous = hasAiSearchData(content);
    return make('running', previous ? RUNNING_WITH_PREVIOUS : RUNNING_EMPTY, true, { analyzedFor, engines: previous ? engines : [] });
  }
  if (!same) return make('outdated', OUTDATED_REASON, false, { analyzedFor });

  const degradedParts = (content.analysisDegraded && content.analysisDegraded.parts) || [];
  const aiDegraded = st === 'failed' || Array.from(degradedParts).includes('ai_search');
  if (aiDegraded && hasAiSearchData(content)) {
    return make('stale', st === 'failed' ? STALE_FAILED_REASON : STALE_DEGRADED_REASON, true, { analyzedFor, engines });
  }

  if (state && state.status && Object.prototype.hasOwnProperty.call(AI_SEARCH_REASONS, state.status)) {
    return make(state.status, AI_SEARCH_REASONS[state.status], true, { analyzedFor, engines });
  }
  // Legacy rows (analysed before aiSearchState): derived from what is stored,
  // mirroring engine aisearch.AnswerAnalysisStatus.
  const analysis = content.aiAnswerAnalysis;
  if (analysis && Array.isArray(analysis.query_groups) && analysis.query_groups.length > 0) {
    return make('ok', '', true, { analyzedFor });
  }
  const conversations = Array.isArray(content.aiConversations) ? content.aiConversations : [];
  if (conversations.length === 0) return make('no_conversations', AI_SEARCH_REASONS.no_conversations, true, { analyzedFor });
  return make('failed', AI_SEARCH_REASONS.failed, true, { analyzedFor });
}

/** C4 `aiSearchStatus` object ({ status, reason, engines, analyzedFor }). */
function aiSearchStatus(content) {
  return aiSearchView(content).status;
}

module.exports = {
  aiSearchStatus,
  aiSearchView,
  aiSearchReason,
  analysedInputsMatch,
  analysedPrimaryKeyword,
  cleanEngineStatuses,
  phraseShapeReason,
  isPhraseShaped,
  foreignScriptTerm,
  clippedVerbObject,
  isKeywordSubPhrase,
  hasPageTextModifier,
  isChromeHeading,
  stripSiteName,
  cleanCompetitorPage,
  servedCompetitorPages,
  targetKeywordList,
  topicTermCeiling,
  clampHeadingTargets,
  servedBenchmark,
  servedContentBrief,
  visibleNlpTerms,
};
