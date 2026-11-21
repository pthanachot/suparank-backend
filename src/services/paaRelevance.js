/**
 * People Also Ask relevance (QA B70 residue).
 *
 * Google's PAA box drifts: for "how to write a content brief" it also returns
 * "What are the 5 parts of a design brief?". Passed to the AI unfiltered, /faq
 * added that question to an article about content briefs. Sharing ONE token
 * ("brief") is not relevance.
 *
 * Rule (deterministic, no model): a question is kept only when it contains
 * every word of the keyword's HEAD NOUN PHRASE, compared by stem. The head noun
 * phrase is read without a parser: drop the leading "how to <verb>" / question
 * words, cut at the first preposition ("... for startups"; after "of" the topic
 * is the part that follows: "benefits of green tea"), drop stop words, and take
 * the last two words that remain (English noun phrases end on their head).
 *
 *   "how to write a content brief"            -> content brief
 *   "best espresso machine under 500"         -> espresso machine
 *   "content marketing strategy for startups" -> marketing strategy
 *   "benefits of green tea"                   -> green tea
 *
 * A keyword with no Latin words (Thai, Japanese, ...) or no usable words is
 * not judged: every question passes, as before.
 */
const { stem, tokenize } = require('./stemmer');

const STOP = new Set([
  'a', 'an', 'the', 'and', 'or', 'your', 'my', 'our', 'their', 'is', 'are', 'was', 'be', 'do', 'does', 'did', 'can', 'should',
  'will', 'you', 'it', 'this', 'that', 'what', 'why', 'when', 'where', 'which', 'who', 'how', 'best', 'top', 'good', 'great',
  'new', 'free', 'vs', 'versus', 'much', 'many',
]);
// Words that end the head noun phrase: what follows qualifies it.
const PREPOSITIONS = new Set(['for', 'in', 'with', 'without', 'on', 'at', 'under', 'over', 'near', 'from', 'by', 'to', 'vs', 'versus', 'like']);
const YEAR_OR_NUMBER = /^\d+$/;

/**
 * The stemmed words of the keyword's head noun phrase (0, 1 or 2 words).
 * @param {string} keyword
 * @returns {string[]}
 */
function headNounPhrase(keyword) {
  let words = tokenize(String(keyword || ''));
  if (words.length === 0) return [];
  // "how to <verb> ...", "how do i <verb> ...": the verb is not the topic.
  if (words[0] === 'how' && words[1] === 'to') words = words.slice(3);
  else if (words[0] === 'how' && (words[1] === 'do' || words[1] === 'can' || words[1] === 'should')) words = words.slice(4);
  // "benefits of green tea", "types of content briefs": the topic follows "of".
  const ofAt = words.lastIndexOf('of');
  if (ofAt >= 0 && ofAt < words.length - 1) words = words.slice(ofAt + 1);
  // Cut at the first preposition that has a topic word before it.
  const kept = [];
  for (const w of words) {
    if (PREPOSITIONS.has(w) && kept.length > 0) break;
    if (STOP.has(w) || PREPOSITIONS.has(w) || YEAR_OR_NUMBER.test(w)) continue;
    kept.push(w);
  }
  return kept.slice(-2).map(stem);
}

/**
 * True when the question is about the keyword's topic.
 * @param {string} question
 * @param {string} keyword
 */
function isRelevantQuestion(question, keyword) {
  const head = headNounPhrase(keyword);
  if (head.length === 0) return true;
  const have = new Set(tokenize(String(question || '')).map(stem));
  return head.every((w) => have.has(w));
}

/** Fewer strict matches than this and the best partial matches are added. */
const MIN_QUESTIONS = 3;

/** Every topic word of the keyword, stemmed ("how to lose weight fast" -> lose, weight, fast). */
function keywordWords(keyword) {
  const out = [];
  for (const w of tokenize(String(keyword || ''))) {
    if (STOP.has(w) || PREPOSITIONS.has(w) || w === 'of' || YEAR_OR_NUMBER.test(w)) continue;
    const s = stem(w);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * How well a question that failed the strict rule still fits the keyword:
 * the number of the keyword's topic words it contains, or 0 when it is about
 * a different kind of the head noun ("design brief" for "content brief": the
 * head noun is there, behind a modifier the keyword does not have) or shares
 * fewer than half of the keyword's words.
 */
function partialScore(question, keyword) {
  const kw = keywordWords(keyword);
  if (kw.length === 0) return 0;
  const raw = tokenize(String(question || ''));
  const stems = raw.map(stem);
  const head = headNounPhrase(keyword);
  const noun = head[head.length - 1];
  for (let i = 1; i < stems.length; i++) {
    if (stems[i] !== noun) continue;
    const before = raw[i - 1];
    if (!STOP.has(before) && !PREPOSITIONS.has(before) && before !== 'of' && !YEAR_OR_NUMBER.test(before) && !kw.includes(stems[i - 1])) return 0;
  }
  const score = kw.filter((w) => stems.includes(w)).length;
  return score >= Math.max(1, Math.ceil(kw.length / 2)) ? score : 0;
}

/**
 * Keep the questions that are about the keyword's topic, in order. The strict
 * rule can be too strict for a keyword with no clear head noun ("how to lose
 * weight fast" reads as "weight fast"), and an empty list means /faq has
 * nothing to work from. So when fewer than MIN_QUESTIONS pass, the best
 * partial matches (partialScore) fill the list up to MIN_QUESTIONS. A question
 * that shares nothing with the keyword is never added.
 * @param {string[]} questions
 * @param {string} keyword
 * @returns {string[]}
 */
function filterRelevantQuestions(questions, keyword) {
  if (!Array.isArray(questions)) return [];
  const strict = new Set();
  questions.forEach((q, i) => { if (isRelevantQuestion(q, keyword)) strict.add(i); });
  if (strict.size < MIN_QUESTIONS) {
    const partial = questions
      .map((q, i) => ({ i, score: strict.has(i) || typeof q !== 'string' ? 0 : partialScore(q, keyword) }))
      .filter((c) => c.score > 0)
      .sort((x, y) => y.score - x.score || x.i - y.i)
      .slice(0, MIN_QUESTIONS - strict.size);
    partial.forEach((c) => strict.add(c.i));
  }
  return questions.filter((_, i) => strict.has(i));
}

module.exports = { headNounPhrase, isRelevantQuestion, filterRelevantQuestions, partialScore };
