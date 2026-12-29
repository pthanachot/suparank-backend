/**
 * Brand Voice and Writer Avatar guides (markdown), generated from saved
 * settings.
 *
 * The guides are what the model reads. The backend pushes them to the Writing
 * Engine with every editor session, and the brand voice test, the avatar test
 * and the automatic avatar samples use them as their system prompt. Every rule
 * is phrased so a reader, or a program, can check it: a never-use word either
 * appears or it does not, a short sentence has a word count.
 *
 * Shared with the editor UI and the engine push (Brand Voice QA, Dec 2026):
 *  - SLIDER_BANDS / sliderLabel: the one source for slider labels. The voice
 *    editor, the list card and these guides show the same words for a value.
 *  - normalizeWordList: how a vocabulary list is split and de-duplicated.
 *  - OPENING_STYLES: the avatar opening style keys and the editor's labels.
 */

/* ── Slider bands (one source for the editor, list card and guide) ───────── */

// A value is in the first band whose upper limit it does not exceed, and in
// the fifth band above the last limit: <= 25, <= 45, <= 55, <= 75, else.
const SLIDER_BAND_LIMITS = [25, 45, 55, 75];

const SLIDER_BANDS = {
  formality: ['Very casual', 'Leaning casual', 'Balanced', 'Leaning formal', 'Very formal'],
  warmth: ['Neutral', 'Slightly warm', 'Balanced', 'Warm', 'Very warm'],
  humor: ['Serious', 'Mostly serious', 'Balanced', 'Witty', 'Very witty'],
  technicality: ['Very accessible', 'Mostly accessible', 'Balanced', 'Leaning technical', 'Very technical'],
};

const SLIDER_NAMES = {
  formality: 'Formality',
  warmth: 'Warmth',
  humor: 'Humor',
  technicality: 'Technicality',
};

// What each band asks of the writer, in the same order as SLIDER_BANDS.
const SLIDER_GUIDANCE = {
  formality: [
    "Write like you're texting a smart friend.",
    'Conversational, but still clear and structured.',
    'Professional but approachable.',
    'Structured, polished language.',
    'Academic or corporate tone with precise language.',
  ],
  warmth: [
    'Stick to facts. Avoid emotional language.',
    'Friendly but measured.',
    'Professional and personable.',
    'Connect with the reader emotionally. Use empathetic language.',
    'Deeply empathetic, encouraging and supportive.',
  ],
  humor: [
    'No humor. Focus on clarity and authority.',
    'Mostly serious, with occasional dry wit.',
    'Light touches of humor where they fit.',
    'Use clever observations and light humor regularly.',
    'Humor is a core part of the voice.',
  ],
  technicality: [
    'Explain everything simply. No jargon.',
    'Use simple language. Define any technical term.',
    'Assume some familiarity, but still explain key concepts.',
    'Comfortable using industry terminology.',
    'Expert-level language for specialist audiences.',
  ],
};

function isSliderValue(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function sliderBandIndex(value) {
  for (let i = 0; i < SLIDER_BAND_LIMITS.length; i += 1) {
    if (value <= SLIDER_BAND_LIMITS[i]) return i;
  }
  return SLIDER_BAND_LIMITS.length;
}

/**
 * The editor's label for a slider value: sliderLabel('formality', 35) is
 * 'Leaning casual'. Returns '' for an unknown slider or a missing value.
 */
function sliderLabel(key, value) {
  const bands = SLIDER_BANDS[key];
  if (!bands || !isSliderValue(value)) return '';
  return bands[sliderBandIndex(value)];
}

// "- **Formality: Leaning casual** (35/100). Conversational, but still ..."
function sliderLine(key, value) {
  const label = sliderLabel(key, value);
  const guidance = SLIDER_GUIDANCE[key][sliderBandIndex(value)];
  return `- **${SLIDER_NAMES[key]}: ${label}** (${Math.round(value)}/100). ${guidance}`;
}

/* ── Vocabulary lists ─────────────────────────────────────────────────────── */

/**
 * Split a vocabulary list the way it is stored (D7): entries split on commas
 * and new lines, trimmed (inner runs of spaces become one), empties removed,
 * and repeats removed without regard to case, keeping the first spelling.
 * "crucial, seamless" becomes two words. Accepts an array of strings or a
 * single string. The voice editor applies the same rules (voiceRules.ts).
 */
function normalizeWordList(list) {
  if (list == null) return [];
  const items = Array.isArray(list) ? list : [list];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    for (const part of item.split(/[,\r\n]+/)) {
      const word = part.replace(/\s+/g, ' ').trim();
      if (!word) continue;
      const key = word.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(word);
    }
  }
  return out;
}

const NEVER_USE_RULE = 'Never write these words or phrases in any form. That includes plurals, other verb forms and different capital letters.';
// Round 4 ("Never use wins", M8): the voice's and the writer's lists are one
// rule set. A word on any Never use list is never written, even where another
// list says to always use it.
const NEVER_USE_WINS = 'Never use wins: a word on any Never use list (the brand voice\'s or the writer\'s) is never written, even if a list says to always use it.';
// ce10 (agency report, Dec 10): always-use words were stuffed into every
// output and printed in quotation marks. They are optional, at most once per
// section, plain words. Never use holds in every language (a Thai plan wrote
// ปลดล็อก for a banned "unlock").
const ALWAYS_USE_RULE = 'These are optional. Use one only where it fits what the sentence already says, at most once per section. Skipping one is fine. '
  + 'Write them as plain words, never in quotation marks. Never invent a fact, feature, price or claim to fit one in.';
const NEVER_USE_LANGUAGE = 'This holds in every language: in an article in another language, never write a translation of these words either.';

// A perspective's own words. Saves refuse them as never-use words (D7); a
// voice saved before that keeps them out of its guide, so the guide never
// asks for "you" and bans it in the same breath.
const PERSPECTIVE_OWN_WORDS = {
  you: ['you', 'your', 'yours', 'yourself'],
  we: ['we', 'our', 'ours', 'us'],
  they: ['they', 'their', 'them'],
};

// Never-use first: it is the hard rule. A word in both lists stays only in
// never-use (never-use wins, as in the engine's rules).
// "US" in capitals is the country: its own key, never the pronoun "us".
const banKey = (w) => (w.trim() === 'US' ? 'US' : w.toLowerCase());

function pushVocabulary(lines, { heading, avoidHeading, useHeading, avoidWords, useWords, perspective }) {
  const own = new Set(PERSPECTIVE_OWN_WORDS[perspective] || []);
  const avoid = normalizeWordList(avoidWords).filter((w) => !own.has(banKey(w)));
  const avoidKeys = new Set(avoid.map(banKey));
  const use = normalizeWordList(useWords).filter((w) => !avoidKeys.has(banKey(w)));
  if (avoid.length === 0 && use.length === 0) return;
  lines.push(heading);
  if (avoid.length > 0) {
    lines.push(avoidHeading);
    lines.push(NEVER_USE_RULE);
    lines.push(NEVER_USE_LANGUAGE);
    lines.push(NEVER_USE_WINS);
    for (const w of avoid) lines.push(`- "${w}"`);
    lines.push('');
  }
  if (use.length > 0) {
    lines.push(useHeading);
    lines.push(ALWAYS_USE_RULE);
    // ce10: plain, unquoted (a quoted list was copied with its quotes).
    for (const w of use) lines.push(`- ${w}`);
    lines.push('');
  }
}

/* ── Brand Voice Markdown ─────────────────────────────────────────────────── */

// The voice ranks above the brief for style; the brief keeps the substance
// (D1). Scoped to the brief on purpose: the engine's own precedence line, which
// follows this guide in the prompt, lets a style the user asks for in their own
// message win, and the two must not disagree.
const VOICE_PRECEDENCE = 'Follow these style rules in everything you write: tone, perspective, word choice, sentence style and formatting. '
  + 'If a brief or its writer instructions ask for a different style, these rules win. '
  + 'The brief still sets the topic, keywords, structure and length.';

const PERSPECTIVE_RULES = {
  you: 'Second person: speak to the reader directly as "you" and "your". Make it personal.',
  we: 'First person plural: write as the brand, using "we", "our" and "us". Make "we" the main voice of the text.',
  they: 'Third person: write about users, teams and organizations as "they", "their" and "them". '
    + 'Do not speak to the reader as "you", and do not write as "we".',
};

// Round 3 (M5): who each pronoun means. A "we" voice turned the reader into
// the brand ("It lets our team update deals anywhere", "pick the best CRM for
// us") and added claims ("We can help close deals faster"). `brand` is the
// brand's name when known, else a description of it.
// "yourselves" too, as sessionVoice's bansReaderWords and the engine count it.
const READER_WORDS_BANNED = ['you', 'your', 'yours', 'yourself', 'yourselves'];

function perspectiveDetails(perspective, { brand, avoidsYou }) {
  if (perspective === 'we') {
    const lines = [
      `"We", "our" and "us" always mean ${brand}. They never mean the reader.`,
      avoidsYou
        // Examples stay topic-free: this guide shapes every article of the
        // voice, and a CRM example leaked into others would read as off-topic.
        ? 'This voice never uses "you" or "your". Name the reader in the third person instead, such as "readers", "teams" or "their team".'
        : 'The reader\'s own actions, needs and choices stay the reader\'s. Write "your team" or "your business", never "our team".',
      'Never write "for us", "helps us", "our team" or "our customers" about the reader\'s business.',
      'Never add a claim about what the brand offers or can do. Say only what the brief or the user gives you.',
    ];
    return lines;
  }
  if (perspective === 'they') {
    return [
      '"They", "their" and "them" mean the people the text is about, such as customers, teams or users.',
      'The reader is never "you". The brand is never "we". Name the brand when the text must mention it.',
      'Never add a claim about what the brand offers or can do.',
    ];
  }
  return [
    '"You" and "your" always mean the reader.',
    `If the text speaks for the brand, "we", "our" and "us" mean ${brand}. They never mean the reader.`,
    'Never add a claim about what the brand offers or can do.',
  ];
}

const SENTENCE_STYLE_RULES = {
  short: 'Short & punchy: keep the average sentence to 12 words or fewer, and never write a sentence over 20 words. One idea per sentence.',
  mixed: 'Mixed: vary the rhythm. Follow a longer sentence that gives context with a short one that lands the point.',
  detailed: 'Long & detailed: use fuller sentences that give context and nuance. Keep each one clear and easy to follow.',
};

// Labels match the editor's options (FORMATTING_OPTIONS in the voice editor).
const FORMATTING_RULES = {
  'questions-as-headings': 'Questions as headings: write every H2 and H3 heading as a question, such as "Why does this matter?".',
  'short-paragraphs': 'Short paragraphs: keep every paragraph to 3 sentences or fewer (2 to 3 lines).',
  'numbered-lists': 'Numbered lists over bullets: when you write a list, number it. Do not use bullet points.',
  'bold-openers': 'Bold first sentence: bold the first sentence of every section, right after its heading.',
  'no-intro-filler': 'No filler intro: open with the point. Never start with a warm-up line such as "In today\'s fast-paced world" or "In this article, we will".',
};

/**
 * Generate brand_voice.md from settings.
 * @param {Object} s - settings { formality, warmth, humor, technicality, perspective, sentenceStyle, formattingHabits, useWords, avoidWords }
 * @param {Object} [opts]
 * @param {string} [opts.brandName] - the brand's name, when known: the
 *   perspective lines then say who "we" is by name (round 3, M5). Without it
 *   they say "the brand (the company this content is published for)".
 * @returns {string} Markdown content
 */
function generateBrandVoiceMarkdown(s, opts = {}) {
  return ['# Brand Voice Guide', '', ...voiceSettingLines(s, opts)].join('\n');
}

/**
 * The guide of a pro voice (config/proVoices): how it writes, then the same
 * sections every voice has. The written guide stands FIRST on purpose: the
 * writing engine cuts the voice of an inline edit at 4,000 bytes and always
 * sends the checkable rules whole, so the part only this text holds must fit
 * before the cut.
 * @param {Object} s - settings, as for generateBrandVoiceMarkdown
 * @param {string} guide - the voice's own writing guide
 * @param {Object} [opts] - as for generateBrandVoiceMarkdown
 * @returns {string} Markdown content
 */
function generateProVoiceMarkdown(s, guide, opts = {}) {
  const lines = ['# Brand Voice Guide', '', String(guide || '').trim(), ''];
  // The writer avatar of this run bans "you": the settings below say so too,
  // and the guide may still speak of the reader as "you".
  if (opts.readerBanned === true) {
    lines.push('For this article, never write "you" or "your", also where the text above speaks of "you". Name the reader in the third person.', '');
  }
  return [...lines, ...voiceSettingLines(s, opts)].join('\n');
}

/** Everything under the title that comes from the settings, as lines. */
function voiceSettingLines(s, { brandName, readerBanned = false } = {}) {
  const settings = s || {};
  const lines = [VOICE_PRECEDENCE, ''];

  const toneKeys = Object.keys(SLIDER_BANDS).filter((key) => isSliderValue(settings[key]));
  if (toneKeys.length > 0) {
    lines.push('## Tone');
    for (const key of toneKeys) lines.push(sliderLine(key, settings[key]));
    lines.push('');
  }

  const perspective = PERSPECTIVE_RULES[settings.perspective] ? settings.perspective : 'you';
  const name = typeof brandName === 'string' ? brandName.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  const avoidKeys = new Set(normalizeWordList(settings.avoidWords).map((w) => w.toLowerCase()));
  lines.push('## Perspective');
  lines.push(PERSPECTIVE_RULES[perspective]);
  for (const line of perspectiveDetails(perspective, {
    brand: name ? `${name}, the brand` : 'the brand (the company this content is published for)',
    // readerBanned: the session's writer avatar bans "you" (round 3 trace N3),
    // so the reader is written in the third person, as the engine's rules say.
    avoidsYou: readerBanned === true || READER_WORDS_BANNED.some((w) => avoidKeys.has(w)),
  })) {
    lines.push(`- ${line}`);
  }
  lines.push('');

  lines.push('## Sentence Style');
  lines.push(SENTENCE_STYLE_RULES[settings.sentenceStyle] || SENTENCE_STYLE_RULES.mixed);
  lines.push('');

  const habits = [...new Set(Array.isArray(settings.formattingHabits) ? settings.formattingHabits : [])]
    .filter((habit) => FORMATTING_RULES[habit]);
  if (habits.length > 0) {
    lines.push('## Formatting Habits');
    for (const habit of habits) lines.push(`- ${FORMATTING_RULES[habit]}`);
    lines.push('');
  }

  pushVocabulary(lines, {
    heading: '## Vocabulary Rules',
    avoidHeading: '### Never Use',
    useHeading: '### Always Use',
    avoidWords: settings.avoidWords,
    useWords: settings.useWords,
    perspective,
  });

  return lines;
}

/* ── Avatar Markdown ──────────────────────────────────────────────────────── */

// Keys and labels match the avatar editor's Opening Style options.
const OPENING_STYLES = {
  contrarian: {
    label: 'Bold contrarian take',
    rule: 'open with a claim that challenges common wisdom, such as "Here\'s what nobody talks about...".',
  },
  question: {
    label: 'Provocative question',
    rule: 'open with a question that makes the reader stop and think, such as "Why does every SaaS company...?".',
  },
  problem: {
    label: 'Pain point first',
    rule: "open with the reader's problem or frustration, stated plainly.",
  },
  stat: {
    label: 'Surprising stat',
    rule: 'open with a striking number. Only use a statistic from the brief or the user, and never invent one. '
      + 'If you have none, open with a concrete fact instead.',
  },
};

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Generate avatar.md from an avatar document (the avatar only; the brand voice
 * guide is joined to it where it is used).
 * @param {Object} avatar - Full avatar document (lean object)
 * @returns {string} Markdown content
 */
function generateAvatarMarkdown(avatar) {
  const a = avatar || {};
  const name = text(a.name) || 'Writer';
  const lines = [`# Writer Avatar: ${name}`, ''];
  // Round 4 (M8): the profile used to "override" the voice, and samples and
  // tests wrote "you" and "your" that the voice bans. It adds to the voice;
  // it never changes its perspective, and Never use always wins.
  lines.push(`Write as ${name}. Keep every brand voice rule. This profile can change the tone and add word choices and habits. `
    + 'It never changes the brand voice\'s perspective. ' + NEVER_USE_WINS);
  lines.push('');

  // Identity
  const identity = [];
  if (text(a.role)) identity.push(`- **Role**: ${text(a.role)}`);
  if (text(a.experience)) identity.push(`- **Experience**: ${text(a.experience)}`);
  if (text(a.tagline)) identity.push(`- **Tagline**: ${text(a.tagline)}`);
  if (identity.length > 0) {
    lines.push('## Identity', ...identity, '');
  }

  // Background & expertise
  if (text(a.background)) {
    lines.push('## Background');
    lines.push(text(a.background));
    lines.push('');
  }

  // Personality Traits
  const traits = (Array.isArray(a.traits) ? a.traits : []).map(text).filter(Boolean);
  if (traits.length > 0) {
    lines.push('## Personality Traits');
    lines.push(traits.join(', '));
    lines.push('');
  }

  // Writing Quirks
  if (text(a.writingQuirks)) {
    lines.push('## Writing Quirks');
    lines.push(text(a.writingQuirks));
    lines.push('');
  }

  // Tone Overrides (same labels as the voice's tone lines)
  const overrides = a.toneOverrides || {};
  const overrideKeys = ['formality', 'warmth', 'humor', 'technicality'].filter((key) => isSliderValue(overrides[key]));
  if (overrideKeys.length > 0) {
    lines.push('## Tone Overrides');
    lines.push("These replace the brand voice's tone settings for this writer:");
    for (const key of overrideKeys) lines.push(sliderLine(key, overrides[key]));
    lines.push('');
  }

  // Vocabulary
  const vocab = a.vocabulary || {};
  pushVocabulary(lines, {
    heading: '## Vocabulary',
    avoidHeading: `### ${name} Never Uses`,
    useHeading: `### ${name} Always Uses`,
    avoidWords: vocab.avoids,
    useWords: vocab.uses,
  });

  // Opening Style (the editor stores a key; write its label and what it means)
  const opening = text(a.openingStyle);
  if (opening) {
    const style = OPENING_STYLES[opening];
    lines.push('## Opening Style');
    lines.push(style ? `${style.label}: ${style.rule}` : opening);
    lines.push('');
  }

  // Signature Sample
  if (text(a.sample)) {
    lines.push('## Signature Writing Sample');
    lines.push('Copy its rhythm and attitude. Do not copy a word a Never use list bans, or a pronoun the brand voice\'s perspective rules out.');
    for (const line of text(a.sample).split(/\r?\n/)) lines.push(`> ${line}`);
    lines.push('');
  }

  // Learned Writing Insights from uploads
  const learnedUploads = (a.uploads || []).filter((u) => u.status === 'learned' && u.summary);
  if (learnedUploads.length > 0) {
    lines.push('## Learned Writing Insights');
    for (const upload of learnedUploads) {
      lines.push(`### From "${upload.originalName}"`);
      lines.push(upload.summary);
      lines.push('');
    }
  }

  return lines.join('\n');
}

module.exports = {
  generateBrandVoiceMarkdown,
  generateProVoiceMarkdown,
  generateAvatarMarkdown,
  SLIDER_BANDS,
  SLIDER_BAND_LIMITS,
  sliderLabel,
  normalizeWordList,
  OPENING_STYLES,
};
