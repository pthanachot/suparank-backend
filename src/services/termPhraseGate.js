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

/**
 * Why a term is not a recommendable phrase, or '' when it passes.
 * English only: every other language (Thai, Korean, ...) always passes.
 */
function phraseShapeReason(term, lang, keyword) {
  if (!englishRulesApply(lang, term)) return '';
  const words = gateWords(term);
  if (words.length < 2) return '';
  if (keyword && isKeywordSubPhrase(term, keyword)) return '';
  const last = words.length - 1;
  if (LEADING_JUNK.has(words[0]) || TRAILING_JUNK.has(words[last])) return 'junk_edge';
  if (DANGLING_TAIL.has(words[last]) && !QUESTION_WORDS.has(words[0])) return 'dangling_edge';
  if (ADVERBS.has(words[0]) || ADVERBS.has(words[last])) return 'adverb_edge';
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

function isPhraseShaped(term, lang, keyword) {
  return phraseShapeReason(term, lang, keyword) === '';
}

// QA R5 B41: twin of engine/internal/nlp/tfidf.go HasSearchModifier, with
// the same word lists (keep them in sync). Search-query modifiers ("… pdf",
// "… thing", "free …") are queries, not words an article should use. The
// engine applied the rule at analysis time only, so analyses stored before
// it (18-21 Nov) still served "… thing", "… pdf", "… book", "… course".
// tests/fixtures/searchModifier/cases.json is run by both.
const SEARCH_MODIFIER_WORDS = new Set([
  'pdf', 'pdfs', 'ppt', 'pptx', 'doc', 'docx',
  'book', 'books', 'ebook', 'ebooks',
  'course', 'courses',
  'free', 'download', 'downloads',
  'template', 'templates',
  'example', 'examples', 'sample', 'samples',
  'worksheet', 'worksheets',
  'reddit', 'youtube', 'quizlet',
  'thing', 'things', 'stuff',
  'agency', 'agencies', 'company', 'companies',
  'job', 'jobs', 'salary', 'salaries',
]);
const LEADING_SEARCH_MODIFIER_WORDS = new Set(['free', 'download']);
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

/** True when a term is, or is decorated with, a search-query modifier. */
function hasSearchModifier(term, lang, keyword) {
  if (!englishRulesApply(lang, term)) return false;
  const words = String(term || '').toLowerCase().split(/\s+/).filter(Boolean).map((w) => w.replace(MODIFIER_TRIM, ''));
  if (words.length === 0) return false;
  const exempt = new Set();
  for (const raw of String(keyword || '').toLowerCase().split(/[\s-]+/)) {
    const w = raw.replace(MODIFIER_TRIM, '');
    if (!w) continue;
    // Every modifier word pluralizes with -s (course/courses) or -y/-ies.
    exempt.add(w);
    exempt.add(`${w}s`);
    if (w.length > 1 && w.endsWith('s')) exempt.add(w.slice(0, -1));
    if (w.length > 2 && w.endsWith('y')) exempt.add(`${w.slice(0, -1)}ies`);
    if (w.length > 3 && w.endsWith('ies')) exempt.add(`${w.slice(0, -3)}y`);
  }
  const isMod = (w) => SEARCH_MODIFIER_WORDS.has(w) && !exempt.has(w);
  const n = words.length;
  if (n >= 2 && words[n - 2] === 'near' && words[n - 1] === 'me' && !(exempt.has('near') && exempt.has('me'))) return true;
  if (isMod(words[n - 1]) && !(n >= 2 && MODIFIER_COMPOUND_EXCEPTIONS.has(`${words[n - 2]} ${words[n - 1]}`))) return true;
  if (n >= 2 && LEADING_SEARCH_MODIFIER_WORDS.has(words[0]) && !exempt.has(words[0])
    && !MODIFIER_COMPOUND_EXCEPTIONS.has(`${words[0]} ${words[1]}`)) return true;
  return false;
}

// QA R5 B128: twin of engine/internal/crawler/chrome.go (IsChromeHeading,
// StripSiteName), same lists (keep them in sync). Competitor outlines stored
// before the engine cleaned them keep "See also", "References", "Most
// popular pages", "GET STARTED WITH …", "303K", plan names, and titles end
// in "- Wikipedia". tests/fixtures/competitorChrome/cases.json is run by both.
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
const STAT_HEADING_RE = /^\d[\d.,]*\s*(%|[kmb]|bn|mm|x|×)?(\s*\/\s*\d[\d.,]*)?$/;
const YEAR_HEADING_RE = /^(19|20)\d\d$/;
const LEADING_NUMBER_RE = /^\d{1,2}[.)]\s+/;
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

/** A heading that labels page furniture, not a section of the article. */
function isChromeHeading(heading) {
  const s = normalizeHeading(heading);
  if (!s) return false;
  if (CHROME_HEADING_TEXTS.has(s) || PLAN_NAME_HEADINGS.has(s)) return true;
  if (STAT_HEADING_RE.test(s) && !YEAR_HEADING_RE.test(s)) return true;
  if (CHROME_HEADING_PREFIXES.some((p) => s.startsWith(p))) return true;
  if ((s.startsWith('get started') || s.startsWith('try ')) && CTA_TAILS.some((t) => s.endsWith(t))) return true;
  return false;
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

/** The title without the site's name: "X - Wikipedia" -> "X". Never shorter than two words. */
function stripSiteName(title, pageUrl) {
  let t = String(title || '').trim();
  const labels = siteLabels(pageUrl);
  if (!t || labels.length === 0) return t;
  let stripped = false;
  for (let i = 0; i < 4; i++) {
    const seps = [...t.matchAll(new RegExp(TITLE_SEPARATOR, 'g'))];
    if (seps.length === 0) break;
    const last = seps[seps.length - 1];
    const head = t.slice(0, last.index).trim();
    const tail = t.slice(last.index + last[0].length).trim();
    if (wordsOf(head).length < 2 && [...head].length < 8) break;
    const brand = namesSite(tail, labels);
    const section = GENERIC_SITE_SECTIONS.has(tail.toLowerCase())
      && (stripped || head.split(new RegExp(TITLE_SEPARATOR)).some((seg) => namesSite(seg, labels)));
    if (!brand && !section) break;
    t = head;
    stripped = true;
  }
  if (!stripped) {
    const sep = t.match(new RegExp(TITLE_SEPARATOR));
    if (sep) {
      const head = t.slice(0, sep.index).trim();
      const rest = t.slice(sep.index + sep[0].length).trim();
      if (namesSite(head, labels) && wordsOf(rest).length >= 2) t = rest;
    }
  }
  return t;
}

/** One stored competitor page with its outline and title cleaned. */
function cleanCompetitorPage(raw) {
  const p = raw && typeof raw.toObject === 'function' ? raw.toObject() : { ...raw };
  const clean = (list) => (Array.isArray(list) ? list.filter((h) => !isChromeHeading(h)) : list);
  return { ...p, title: stripSiteName(p.title, p.url), h2s: clean(p.h2s), h3s: clean(p.h3s), h4s: clean(p.h4s) };
}

// Same rule as the engine's targetPages: under 300 words or a quarter of the
// median length is a thin page (a gated teaser, a failed scrape), unless
// short pages are the norm (median under 300).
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
 * QA R5 B128: the competitor pages as they should be served: thin pages
 * left out, chrome headings removed, titles without the site name. The
 * stored document is never changed.
 */
function servedCompetitorPages(content) {
  const pages = Array.isArray(content && content.competitorPages) ? content.competitorPages.filter(Boolean) : [];
  return withoutThinPages(pages.map(cleanCompetitorPage));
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
 * a search-query modifier. The article's own target keywords are never
 * hidden: the engine protects them the same way.
 */
function hiddenTermReason(term, lang, keyword, targets) {
  if (targets.has(String(term).trim().toLowerCase())) return '';
  const shape = phraseShapeReason(term, lang, keyword);
  if (shape) return shape;
  return hasSearchModifier(term, lang, keyword) ? 'search_modifier' : '';
}

function targetSet(content) {
  return new Set(targetKeywordList(content).map((k) => k.toLowerCase()));
}

/**
 * The benchmark as it should be served: a shallow copy of content.benchmark
 * with fragment and search-modifier terms flagged `hidden`, topic-term
 * ceilings raised to a finite density-based value, heading targets clamped,
 * and `keywords` listing every target keyword (primary first). Returns null
 * when there is no benchmark. Never mutates the stored document.
 */
function servedBenchmark(content) {
  const stored = content && content.benchmark;
  if (!stored) return null;
  const benchmark = typeof stored.toObject === 'function' ? stored.toObject() : { ...stored };
  const lang = contentLanguage(content);
  const keyword = primaryKeyword(content);
  const targets = targetSet(content);
  const wordTarget = Number(content.targetWordCount) || Number(benchmark.avgWordCount) || 0;
  // QA R5 B114: the editor shows these, and benchmarkToContentBrief hands
  // keywords.slice(1) to the writing engine as secondaryKeywords.
  benchmark.keywords = targetKeywordList(content);

  if (Array.isArray(benchmark.topNlpTerms)) {
    benchmark.topNlpTerms = benchmark.topNlpTerms.map((raw) => {
      const t = raw && typeof raw.toObject === 'function' ? raw.toObject() : { ...raw };
      if (!t.term) return t;
      if (hiddenTermReason(t.term, lang, keyword, targets) !== '') {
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

  Object.assign(benchmark, clampHeadingTargets(benchmark.avgH2Count, benchmark.avgH3Count, Number(benchmark.avgWordCount) || wordTarget));
  return benchmark;
}

/** contentBrief with the same `hidden` flag on its terms (for the Terms panel). */
function servedContentBrief(content) {
  const stored = content && content.contentBrief;
  if (!stored) return null;
  const brief = typeof stored.toObject === 'function' ? stored.toObject() : { ...stored };
  if (!Array.isArray(brief.terms)) return brief;
  const lang = contentLanguage(content);
  const keyword = primaryKeyword(content);
  const targets = targetSet(content);
  brief.terms = brief.terms.map((raw) => {
    const t = raw && typeof raw.toObject === 'function' ? raw.toObject() : { ...raw };
    if (t.term && hiddenTermReason(t.term, lang, keyword, targets) !== '') t.hidden = true;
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

/**
 * QA B84: why the AI Search card is (or is not) filled, derived from what is
 * stored, so it is truthful for articles analysed before the engine reported
 * a status. Mirrors engine aisearch.AnswerAnalysisStatus.
 *   ok               phrases are available
 *   no_conversations no AI engine returned an answer for this keyword
 *   failed           answers were collected but the phrase analysis did not run
 *   null             analysis has not finished yet (nothing to say)
 */
function aiSearchStatus(content) {
  if (!content || content.analysisStatus !== 'ready') return { status: null, reason: '' };
  const analysis = content.aiAnswerAnalysis;
  if (analysis && Array.isArray(analysis.query_groups) && analysis.query_groups.length > 0) {
    return { status: 'ok', reason: '' };
  }
  const conversations = Array.isArray(content.aiConversations) ? content.aiConversations : [];
  if (conversations.length === 0) {
    return { status: 'no_conversations', reason: 'AI search engines returned no answers for this keyword.' };
  }
  // QA R5 B123: no "run the analysis again". With a finished analysis the
  // editor has no re-run control, and a re-run would be paid for the
  // engine's own failure.
  return {
    status: 'failed',
    reason: 'The AI answers were collected, but their phrases could not be analyzed. Your SEO score is not affected.',
  };
}

module.exports = {
  aiSearchStatus,
  phraseShapeReason,
  isPhraseShaped,
  isKeywordSubPhrase,
  hasSearchModifier,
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
