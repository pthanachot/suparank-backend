'use strict';

/**
 * Brand Voice QA (Dec 2026): the voice an editor AI run is given, and the
 * brief-vs-voice conflict check.
 *
 * Every editor AI path (chat turns, agent runs and slash commands, inline
 * edits, Check again) pushes the same payload to the writing engine session
 * (POST /api/session/{id}/brand-voice, contract C1):
 *   - content: the readable guide. The workspace's active brand voice, then the
 *     selected writer avatar, as markdown, regenerated from their CURRENT
 *     settings with the same two functions the save path uses
 *     (brandVoiceMarkdown; brandVoiceController stores exactly their output,
 *     and an avatar's learned uploads live on the avatar document, so nothing
 *     the stored copy holds is lost). An improved guide therefore reaches
 *     voices saved before it without a re-save. A voice with no settings keeps
 *     its stored copy. A pro voice (Custom Voice, Dec 2026) adds the writing
 *     guide of its catalogue entry in front.
 *   - rules: the checkable part (contract C2, writing-engine internal/voice
 *     Rules): perspective, sentence style, habits, always-use and never-use
 *     words (voice plus avatar), tone (the voice's sliders with the avatar's
 *     tone overrides applied) and the two names.
 * No voice and no avatar is { content: '', rules: null }, which clears the
 * voice of a reused session.
 *
 * Word lists are cleaned the way the save path validates new input (D7), so
 * voices saved before that validation get the same treatment: entries split on
 * commas and new lines, trimmed, de-duplicated case-insensitively; the
 * perspective's own words are never never-use words; a word in both lists is
 * a never-use word (as the engine's Rules.Normalized decides). The guide is
 * built from the cleaned lists, so the guide and the rules never disagree.
 *
 * Pure: no I/O.
 */

const brandVoiceMarkdown = require('./brandVoiceMarkdown');
// The output check's pronoun rules (round 3, D1), so the word lists and the
// check agree on what a banned pronoun covers.
const { pronounBan, PRONOUN_FAMILIES } = require('./voiceOutputCheck');

const { generateBrandVoiceMarkdown, generateProVoiceMarkdown, generateAvatarMarkdown } = brandVoiceMarkdown;

const PERSPECTIVES = ['you', 'we', 'they'];
const SENTENCE_STYLES = ['short', 'mixed', 'detailed'];
const HABITS = ['questions-as-headings', 'short-paragraphs', 'numbered-lists', 'bold-openers', 'no-intro-filler'];

// D7: a perspective's own words. They can never be never-use words.
const PERSPECTIVE_WORDS = {
  you: ['you', 'your', 'yours', 'yourself'],
  we: ['we', 'our', 'ours', 'us'],
  they: ['they', 'their', 'them'],
};

// The BrandVoice schema defaults, for a stored voice that lacks a field (a
// lean read applies no defaults).
const SETTING_DEFAULTS = Object.freeze({
  formality: 50, warmth: 50, humor: 50, technicality: 50, perspective: 'you', sentenceStyle: 'mixed',
});

// Bounds on what reaches the prompt. New input is held to 40 characters and
// 30 entries per list (D7); older voices may hold longer entries, and the
// voice and the avatar each bring a list.
const MAX_WORD_CHARS = 100;
const MAX_WORDS = 60;
const MAX_NAME_CHARS = 60;

const AVATAR_ID_RE = /^[a-f0-9]{24}$/i;

/** The avatar id when it can name an avatar (an ObjectId string), else ''. */
function validAvatarId(avatarId) {
  if (avatarId === null || avatarId === undefined) return '';
  const id = String(avatarId).trim();
  return AVATAR_ID_RE.test(id) ? id : '';
}

function lower(w) {
  return w.toLowerCase();
}

/** A slider value 0-100 (integer), or null when unset or not a number. */
function sliderValue(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/**
 * How one stored list is split and de-duplicated: the save path's own
 * normalizeWordList (brandVoiceMarkdown), so the voice editor, the guide and
 * the rules split "crucial, seamless" the same way. The local copy only covers
 * a brandVoiceMarkdown without that export.
 */
function splitWordList(list) {
  if (typeof brandVoiceMarkdown.normalizeWordList === 'function') return brandVoiceMarkdown.normalizeWordList(list);
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    if (typeof entry !== 'string') continue;
    for (const part of entry.split(/[,\r\n]+/)) {
      const w = part.replace(/\s+/g, ' ').trim().replace(/^["“”]+|["“”]+$/g, '').trim();
      if (w) out.push(w);
    }
  }
  return out;
}

/**
 * One word list from any number of stored lists: each split and cleaned
 * (splitWordList), de-duplicated case-insensitively across lists (first
 * spelling kept), bounded.
 */
function wordList(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const w of splitWordList(list)) {
      if (typeof w !== 'string' || !w || w.length > MAX_WORD_CHARS) continue;
      const k = lower(w);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(w);
      if (out.length >= MAX_WORDS) return out;
    }
  }
  return out;
}

function cleanName(name) {
  return typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_CHARS) : '';
}

/** A stored voice's settings, complete and in range. */
function voiceSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const slider = (k) => {
    const v = sliderValue(s[k]);
    return v === null ? SETTING_DEFAULTS[k] : v;
  };
  const habits = Array.isArray(s.formattingHabits)
    ? [...new Set(s.formattingHabits.filter((h) => typeof h === 'string' && HABITS.includes(h)))]
    : [];
  return {
    formality: slider('formality'),
    warmth: slider('warmth'),
    humor: slider('humor'),
    technicality: slider('technicality'),
    perspective: PERSPECTIVES.includes(s.perspective) ? s.perspective : SETTING_DEFAULTS.perspective,
    sentenceStyle: SENTENCE_STYLES.includes(s.sentenceStyle) ? s.sentenceStyle : SETTING_DEFAULTS.sentenceStyle,
    formattingHabits: habits,
    useWords: wordList(s.useWords),
    avoidWords: wordList(s.avoidWords),
  };
}

/** The person ("you", "we", "they") a word is a pronoun form of, or null. "US" in capitals is the country. */
function personOf(word) {
  if (typeof word !== 'string' || word.trim() === 'US') return null;
  const key = lower(word.trim()).replace(/[‘’ʼ]/g, "'");
  for (const [person, forms] of Object.entries(PRONOUN_FAMILIES)) {
    if (forms.includes(key)) return person;
  }
  return null;
}

/**
 * Round 4 ("Never use wins", M8): does a never-use list ban this always-use
 * word? The same word does (any case; "US" in capitals only by "US"), and so
 * does a banned base pronoun for every form of its person (round 3, D1: a
 * contraction or "let's" bans only itself, and nothing is expanded into the
 * voice's own `perspective`).
 */
function bannedBy(avoidList, perspective) {
  const exact = new Set(avoidList.filter((w) => w.trim() !== 'US').map(lower));
  const capitalUS = avoidList.some((w) => w.trim() === 'US');
  const families = new Set(avoidList
    .filter((w) => pronounBan(w, perspective) === 'family' && w.trim() !== 'US')
    .map((w) => personOf(w)));
  return (w) => {
    if (w.trim() === 'US') return capitalUS;
    if (exact.has(lower(w))) return true;
    const person = personOf(w);
    return !!person && families.has(person);
  };
}

/**
 * The four word lists after cleaning: the perspective's own words leave the
 * never-use lists, and a word any never-use list bans (voice or avatar)
 * leaves every always-use list: never-use wins (round 4: a banned base
 * pronoun also takes its other forms out, "your" when "you" is banned).
 */
function cleanedWordLists(settings, vocab) {
  const perspective = settings ? settings.perspective : '';
  const own = new Set(PERSPECTIVE_WORDS[perspective] || []);
  // "US" in capitals is the country, never the voice's own "us".
  const notOwn = (w) => w.trim() === 'US' || !own.has(lower(w));
  const voiceAvoid = settings ? settings.avoidWords.filter(notOwn) : [];
  const avatarAvoid = wordList(vocab.avoids).filter(notOwn);
  const banned = bannedBy([...voiceAvoid, ...avatarAvoid], perspective);
  const notAvoided = (w) => !banned(w);
  return {
    voiceUse: settings ? settings.useWords.filter(notAvoided) : [],
    voiceAvoid,
    avatarUse: wordList(vocab.uses).filter(notAvoided),
    avatarAvoid,
  };
}

/**
 * A stored voice's settings as the editor's AI reads them: complete and in
 * range (voiceSettings), with the word lists cleaned the way
 * sessionVoicePayload cleans them (the perspective's own words leave Never
 * use; a word in both lists leaves Always use). `leftOut` names the words
 * that cleaning dropped. Added for the voice Duplicate (round 3 trace, D7):
 * a copy of an older voice whose lists clash keeps everything but the
 * clashing words. sessionVoicePayload does not use it.
 * @returns {{ settings: object, leftOut: string[] }}
 */
function cleanVoiceSettings(raw) {
  const settings = voiceSettings(raw);
  const lists = cleanedWordLists(settings, {});
  const keptUse = new Set(lists.voiceUse.map(lower));
  const keptAvoid = new Set(lists.voiceAvoid.map(lower));
  const leftOut = new Map();
  for (const w of settings.useWords) if (!keptUse.has(lower(w))) leftOut.set(lower(w), w);
  for (const w of settings.avoidWords) if (!keptAvoid.has(lower(w))) leftOut.set(lower(w), w);
  return {
    settings: { ...settings, useWords: lists.voiceUse, avoidWords: lists.voiceAvoid },
    leftOut: [...leftOut.values()],
  };
}

/** A word list that bans the reader's pronoun ("you", "your", ...). */
const READER_WORDS = new Set(['you', 'your', 'yours', 'yourself', 'yourselves']);
function bansReaderWords(words) {
  return Array.isArray(words) && words.some((w) => typeof w === 'string' && READER_WORDS.has(w.trim().toLowerCase()));
}

function guideFrom(generate, input, stored, what) {
  try {
    const md = generate(input);
    if (typeof md === 'string' && md.trim()) return md;
  } catch (err) {
    console.warn(`[voice] ${what} guide could not be built, the stored copy is used: ${err.message}`);
  }
  return stored;
}

/**
 * The session's voice: { content, rules } (contract C1/C2).
 * @param {object|null} brandVoice  the workspace's active BrandVoice (lean)
 * @param {object|null} avatar      the selected, active Avatar of the same workspace (lean)
 */
function sessionVoicePayload(brandVoice, avatar) {
  const voice = brandVoice && typeof brandVoice === 'object' ? brandVoice : null;
  const writer = avatar && typeof avatar === 'object' ? avatar : null;
  if (!voice && !writer) return { content: '', rules: null };

  // A voice stored without settings keeps its stored guide, and its rules
  // claim nothing the guide may not say (no perspective, lists or tone).
  const hasSettings = !!(voice && voice.settings && typeof voice.settings === 'object');
  const settings = hasSettings ? voiceSettings(voice.settings) : null;
  const vocab = writer && writer.vocabulary && typeof writer.vocabulary === 'object' ? writer.vocabulary : {};
  const lists = cleanedWordLists(settings, vocab);

  const parts = [];
  if (voice) {
    const stored = typeof voice.content === 'string' ? voice.content : '';
    // Round 3 trace (N3): a writer avatar that bans "you" makes the session's
    // rules third person for the reader; the voice guide must say the same.
    const readerBanned = bansReaderWords(lists.avatarAvoid);
    // A pro voice (services/proVoice) also has a written guide of its own.
    const written = voice.pro === true && typeof voice.guide === 'string' ? voice.guide : '';
    const generate = written
      ? (input) => generateProVoiceMarkdown(input, written, { readerBanned })
      : (input) => generateBrandVoiceMarkdown(input, { readerBanned });
    const md = hasSettings
      ? guideFrom(generate, { ...settings, useWords: lists.voiceUse, avoidWords: lists.voiceAvoid }, stored, 'brand voice')
      : stored;
    if (md.trim()) parts.push(md);
  }
  if (writer) {
    const stored = typeof writer.content === 'string' ? writer.content : '';
    const md = guideFrom(generateAvatarMarkdown, { ...writer, vocabulary: { uses: lists.avatarUse, avoids: lists.avatarAvoid } }, stored, 'writer avatar');
    if (md.trim()) parts.push(md);
  }

  const rules = {};
  if (settings) {
    rules.perspective = settings.perspective;
    rules.sentenceStyle = settings.sentenceStyle;
    if (settings.formattingHabits.length) rules.habits = settings.formattingHabits;
  }
  const useWords = wordList(lists.voiceUse, lists.avatarUse);
  const avoidWords = wordList(lists.voiceAvoid, lists.avatarAvoid);
  if (useWords.length) rules.useWords = useWords;
  if (avoidWords.length) rules.avoidWords = avoidWords;
  const overrides = writer && writer.toneOverrides && typeof writer.toneOverrides === 'object' ? writer.toneOverrides : {};
  // UX pass (issue 24): technicality is an avatar override too, like the
  // other three sliders. The writer's value wins over the voice's.
  for (const k of ['formality', 'warmth', 'humor', 'technicality']) {
    const o = sliderValue(overrides[k]);
    const v = o !== null ? o : (settings ? settings[k] : null);
    if (v !== null && v !== undefined) rules[k] = v;
  }
  const voiceName = voice ? cleanName(voice.name) : '';
  const avatarName = writer ? cleanName(writer.name) : '';
  if (voiceName) rules.voiceName = voiceName;
  if (avatarName) rules.avatarName = avatarName;

  return { content: parts.join('\n\n---\n\n'), rules };
}

// ─── Brief vs voice (contract C7) ────────────────────────────────────────
// The brand voice (and the selected avatar) ranks above the brief for style
// (decision D1). When the brief's author instructions ask for another
// perspective, or for the opposite end of formality, the writer is told once
// per run, as a setup warning, and the engine states in the prompt which one
// wins. A PORT of writing-engine internal/voice/conflict.go (Conflicts): the
// same patterns, negation rule and topic words, so the warning and the prompt
// always agree. Change both together.
//   - perspective: the brief asks for second person (says "second person",
//     tells the writer to address the reader as "you", says use "you" or
//     "you/your") while the voice is "we" or "they"; first person plural
//     ("first person plural", "we/our", use "we") while the voice is "you" or
//     "they"; third person ("third person") while the voice is "you" or "we".
//     A brief that also asks for the voice's own perspective ("you" for the
//     reader, "we" for the brand) is not a clash.
//   - formality: the brief asks for a casual, conversational or friendly tone
//     while the formality is 76 or more; for a formal or academic one while it
//     is 25 or less.
// A request preceded in its sentence by a negation (also across a short list:
// "not casual, friendly or chatty") does not count, and tone words that name
// a topic ("user-friendly", "conversational AI", "formal education",
// "academic sources") are skipped.

const VOICE_CONFLICT_CODE = 'voice_conflict';

// conflict.go briefStyleMaxChars / styleReferenceMarker.
const BRIEF_STYLE_MAX_CHARS = 6000;
const STYLE_REFERENCE_MARKER = '## Writing style reference';

const SECOND_PERSON_RE = /\b(?:second|2nd)[\s-]+person\b|\baddress(?:es|ing)?\s+(?:the\s+)?readers?\s+(?:directly\s+)?(?:as|with|using)\s+["'“‘]?you\b|\buse\s+["'“‘]you["'”’]|\byou\s*\/\s*your\b|["'“‘]you["'”’]\s+(?:for|to\s+address|when\s+(?:addressing|talking\s+to|speaking\s+to))\s+(?:the\s+)?(?:readers?|audience|customers?|users?)\b/gi;
const WE_RE = /\b(?:first|1st)[\s-]+person[\s-]+plural\b|\bwe\s*\/\s*(?:our|us)\b|\buse\s+["'“‘]we["'”’]/gi;
const THIRD_PERSON_RE = /\b(?:third|3rd)[\s-]+person\b/gi;
const CASUAL_TONE_RE = /\b(casual|conversational|friendly)\b/gi;
const FORMAL_TONE_RE = /\b(formal|academic)\b/gi;

// Negation scope (same patterns as conflict.go). A negation governs a request
// directly ("don't write in "), across a list that ends in "or"/"nor" ("no
// jargon, slang or ", "don't use jargon or a "), or across one item joined by
// "and" ("avoid jargon and "). A bare comma ends its scope: in "Tone: friendly,
// no jargon, second person" the brief asks for second person. A list still
// open before the request ("not casual, ") governs it only when it goes on to
// end in "or"/"nor" after it ("not casual, friendly or chatty").
const NEG_LEAD = String.raw`(?:\bnot|\bno|\bnever|\bavoid|\bavoiding|\bwithout|\binstead\s+of|\brather\s+than|\bdon['’]?t|\bdo\s+not|\bnor)\s+`;
const NEG_FILL = String.raw`(?:(?:use|using|write|writing|written|be|being|sound|sounding|go|adopt|in|a|an|the|too|overly|very|so|any|it|of)\s+)*`;
const NEG_ITEM = String.raw`[\w'’-]+(?:\s+[\w'’-]+){0,2}`;
const NEGATED_BEFORE_RE = new RegExp(String.raw`${NEG_LEAD}${NEG_FILL}(?:${NEG_ITEM}(?:\s*,\s*${NEG_ITEM}){0,3}\s*,?\s*(?:or|nor)\s+${NEG_FILL}|${NEG_ITEM}\s+and\s+${NEG_FILL})?$`, 'i');
const NEGATED_LIST_OPEN_RE = new RegExp(String.raw`${NEG_LEAD}${NEG_FILL}${NEG_ITEM}(?:\s*,\s*${NEG_ITEM}){0,3}\s*,\s*$`, 'i');
const LIST_CLOSE_AFTER_RE = new RegExp(String.raw`^(?:\s*,\s*${NEG_ITEM}){0,3}\s*,?\s*(?:or|nor)\s+`, 'i');
const SENTENCE_END_RE = /[.!?;\n]/;

const wordSet = (s) => new Set(s.split(/\s+/).filter(Boolean));
// Words after a tone word that make it a topic, not a tone.
const CASUAL_TOPIC_NEXT = wordSet('reader readers user users visitor visitors audience audiences buyer buyers shopper shoppers fan fans player players gamer gamers observer observers wear clothing clothes dress dining game games encounter encounters worker workers employment job jobs basis labor labour');
const CONVERSATIONAL_TOPIC_NEXT = wordSet('ai search searches query queries interface interfaces agent agents bot bots chatbot chatbots commerce marketing platform platforms assistant assistants ui design analytics intelligence model models data');
const FORMAL_TOPIC_NEXT = wordSet('education training qualification qualifications complaint complaints request requests letter letters wear dress attire event events agreement agreements contract contracts definition definitions method methods verification proof proofs logic grammar semantics specification specifications review reviews process processes procedure procedures notice notices charge charges meeting meetings recognition sector employment economy setting settings invitation invitations documentation offer offers approval appeal appeals hearing hearings investigation investigations warning warnings apology');
const ACADEMIC_TOPIC_NEXT = wordSet('research paper papers journal journals study studies source sources institution institutions year years calendar performance record records achievement achievements degree degrees credential credentials publication publications article articles citation citations standing success integrity program programs programme programmes background setting settings staff career careers conference conferences literature library freedom advisor advisors');
// Words before "friendly" that make it a property of a thing ("beginner
// friendly"), not a tone.
const FRIENDLY_TOPIC_PREV = wordSet('user users mobile eco budget beginner beginners family kid kids child children pet pets seo search printer environmentally wallet customer customers newbie novice reader readers');

const ASK_LABEL = {
  you: 'second person ("you")',
  we: 'first person plural ("we")',
  they: 'third person ("they")',
};

/** The part of the author instructions that can ask for a style: no appended style-reference article, bounded. */
function briefStyleText(s) {
  let t = s;
  const i = t.indexOf(STYLE_REFERENCE_MARKER);
  if (i >= 0) t = t.slice(0, i);
  // Non-breaking spaces (pasted from Google Docs) read as spaces, as in Go.
  t = t.replace(/[   ]/g, ' ').trim();
  return t.length > BRIEF_STYLE_MAX_CHARS ? t.slice(0, BRIEF_STYLE_MAX_CHARS) : t;
}

/** A negation governs the request at [start, end), within its sentence. */
function negatedAt(text, start, end) {
  let before = text.slice(0, start);
  const cut = Math.max(before.lastIndexOf('.'), before.lastIndexOf('!'), before.lastIndexOf('?'), before.lastIndexOf(';'), before.lastIndexOf('\n'));
  if (cut >= 0) before = before.slice(cut + 1);
  if (before.length > 80) before = before.slice(before.length - 80);
  if (NEGATED_BEFORE_RE.test(before)) return true;
  if (!NEGATED_LIST_OPEN_RE.test(before)) return false;
  let after = text.slice(end);
  const stop = after.search(SENTENCE_END_RE);
  if (stop >= 0) after = after.slice(0, stop);
  return LIST_CLOSE_AFTER_RE.test(after);
}

/** The perspectives the text asks for (not negated): a Set of 'you' | 'we' | 'they'. */
function askedPerspectives(text) {
  const asked = new Set();
  for (const [p, re] of [['you', SECOND_PERSON_RE], ['we', WE_RE], ['they', THIRD_PERSON_RE]]) {
    for (const m of text.matchAll(re)) {
      if (!negatedAt(text, m.index, m.index + m[0].length)) {
        asked.add(p);
        break;
      }
    }
  }
  return asked;
}

function firstWord(s) {
  return /^[A-Za-z0-9]*/.exec(s.replace(/^[ \t]+/, ''))[0];
}

function lastWordOf(s) {
  return /[A-Za-z0-9]*$/.exec(s.replace(/[ \t]+$/, ''))[0];
}

/** A tone word that names a property or a topic ("user-friendly", "formal education"). */
function toneIsTopic(text, start, end, word) {
  if ((start > 0 && text[start - 1] === '-') || (end < text.length && text[end] === '-')) return true;
  const next = firstWord(text.slice(end)).toLowerCase();
  const prev = lastWordOf(text.slice(0, start)).toLowerCase();
  switch (word) {
    case 'casual': return CASUAL_TOPIC_NEXT.has(next);
    case 'conversational': return CONVERSATIONAL_TOPIC_NEXT.has(next);
    case 'friendly': return FRIENDLY_TOPIC_PREV.has(prev);
    case 'formal': return FORMAL_TOPIC_NEXT.has(next);
    case 'academic': return ACADEMIC_TOPIC_NEXT.has(next);
    default: return false;
  }
}

/** The first tone word of `re` the text asks for, lower case, or ''. */
function askedTone(text, re) {
  for (const m of text.matchAll(re)) {
    const word = m[1].toLowerCase();
    const start = m.index;
    const end = start + m[0].length;
    if (negatedAt(text, start, end) || toneIsTopic(text, start, end, word)) continue;
    return word;
  }
  return '';
}

function withArticle(word) {
  return /^[aeiou]/.test(word) ? `an ${word}` : `a ${word}`;
}

/** "very formal" / "very casual": the C3 band label (brandVoiceMarkdown.sliderLabel), lower case. */
function formalityLabel(f) {
  const label = typeof brandVoiceMarkdown.sliderLabel === 'function' ? brandVoiceMarkdown.sliderLabel('formality', f) : '';
  return (label || (f >= 76 ? 'Very formal' : 'Very casual')).toLowerCase();
}

/**
 * The C7 setup warning for this brief and voice, or null.
 * @param {string} briefText      the brief's author instructions (Content.contentContext)
 * @param {object|null} rules     the session's rules (sessionVoicePayload)
 * @param {object} [opts]
 * @param {boolean} [opts.formalityFromAvatar]  the formality is the avatar's override
 * @returns {{type: 'warning', code: 'voice_conflict', message: string}|null}
 */
function briefVoiceConflict(briefText, rules, { formalityFromAvatar = false } = {}) {
  if (!rules || typeof rules !== 'object' || typeof briefText !== 'string') return null;
  const text = briefStyleText(briefText);
  if (!text) return null;
  const lines = [];

  const p = rules.perspective;
  if (PERSPECTIVES.includes(p)) {
    const asked = askedPerspectives(text);
    // Round 3 trace (N2): a "we" voice speaks to the reader as "you" unless
    // it bans "you", so a brief that asks for second person is no clash
    // (the engine's voice/conflict.go says the same).
    if (p === 'we' && !bansReaderWords(rules.avoidWords)) asked.delete('you');
    if (asked.size > 0 && !asked.has(p)) {
      const ask = PERSPECTIVES.find((a) => asked.has(a));
      lines.push(`Your brief asks for ${ASK_LABEL[ask]}. Your voice uses "${p}".`);
    }
  }

  const f = typeof rules.formality === 'number' ? rules.formality : null;
  if (f !== null && (f >= 76 || f <= 25)) {
    const word = askedTone(text, f >= 76 ? CASUAL_TONE_RE : FORMAL_TONE_RE);
    if (word) {
      // "Your brief also asks", not "It also asks": after "Your voice
      // uses ...", "It" would read as the voice.
      const lead = lines.length ? 'Your brief also asks for' : 'Your brief asks for';
      const who = formalityFromAvatar && rules.avatarName ? `Your writer ${rules.avatarName}` : 'Your voice';
      lines.push(`${lead} ${withArticle(word)} tone. ${who} is ${formalityLabel(f)}.`);
    }
  }

  if (!lines.length) return null;
  let winner = 'the voice';
  // A voice stored without settings has no perspective in its rules, but it
  // still has its name (and its guide on the session).
  if (rules.avatarName) winner = rules.perspective || rules.voiceName ? 'the voice and writer' : 'the writer';
  return {
    type: 'warning',
    code: VOICE_CONFLICT_CODE,
    message: `${lines.join(' ')} The AI follows ${winner} for style.`,
  };
}

/** Did the avatar's tone override set the formality the rules carry? */
function avatarSetsFormality(avatar) {
  const o = avatar && avatar.toneOverrides && typeof avatar.toneOverrides === 'object' ? avatar.toneOverrides : {};
  return sliderValue(o.formality) !== null;
}

module.exports = {
  sessionVoicePayload,
  briefVoiceConflict,
  avatarSetsFormality,
  validAvatarId,
  voiceSettings,
  cleanVoiceSettings,
  wordList,
  VOICE_CONFLICT_CODE,
  PERSPECTIVE_WORDS,
};
