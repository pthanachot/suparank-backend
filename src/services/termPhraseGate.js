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
 * The benchmark as it should be served: a shallow copy of content.benchmark
 * with fragment terms flagged `hidden`, topic-term ceilings raised to a
 * finite density-based value, and heading targets clamped. Returns null when
 * there is no benchmark. Never mutates the stored document.
 */
function servedBenchmark(content) {
  const stored = content && content.benchmark;
  if (!stored) return null;
  const benchmark = typeof stored.toObject === 'function' ? stored.toObject() : { ...stored };
  const lang = contentLanguage(content);
  const keyword = primaryKeyword(content);
  // QA R5 review (S3): a stored target outside 300 to 10,000 is no target.
  const wordTarget = effectiveTargetWords(Number(content.targetWordCount)) || Number(benchmark.avgWordCount) || 0;

  if (Array.isArray(benchmark.topNlpTerms)) {
    benchmark.topNlpTerms = benchmark.topNlpTerms.map((raw) => {
      const t = raw && typeof raw.toObject === 'function' ? raw.toObject() : { ...raw };
      if (!t.term) return t;
      if (phraseShapeReason(t.term, lang, keyword) !== '') {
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
  brief.terms = brief.terms.map((raw) => {
    const t = raw && typeof raw.toObject === 'function' ? raw.toObject() : { ...raw };
    if (t.term && phraseShapeReason(t.term, lang, keyword) !== '') t.hidden = true;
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
  return {
    status: 'failed',
    reason: 'AI answers were collected, but the phrase analysis did not run for this article. Run the analysis again to fill this in.',
  };
}

module.exports = {
  aiSearchStatus,
  phraseShapeReason,
  isPhraseShaped,
  isKeywordSubPhrase,
  topicTermCeiling,
  clampHeadingTargets,
  servedBenchmark,
  servedContentBrief,
  visibleNlpTerms,
};
