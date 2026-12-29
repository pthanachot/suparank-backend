const mongoose = require('mongoose');
const BrandVoice = require('../models/BrandVoice');
const Avatar = require('../models/Avatar');
const BrandVoiceTestLog = require('../models/BrandVoiceTestLog');
const Workspace = require('../models/Workspace');
const {
  generateBrandVoiceMarkdown, generateAvatarMarkdown, normalizeWordList,
} = require('../services/brandVoiceMarkdown');
const { parseFile } = require('../services/fileParser');
const { uploadBuffer, uploadImage, deleteObject, deleteAllWithPrefix } = require('../services/imageStorage');
const writingEngine = require('../services/writingEngine');
const crypto = require('crypto');
const tierService = require('../services/tierService');
const creditService = require('../services/creditService');
const costLedger = require('../services/costLedgerService');
const { resolveCredits } = require('../config/creditRules');
const { resolveOrgId } = require('../middleware/creditGate');
const { onClientGone } = require('../utils/clientGone');
const { sessionVoicePayload, cleanVoiceSettings } = require('../services/sessionVoice');
// The voice in use: a voice steers the editor's AI only once someone chose it.
const activeBrandVoice = require('../services/activeBrandVoice');

// Pro voices (Custom Voice, Dec 2026): the catalogue, the plan and the choice.
const proVoice = require('../services/proVoice');
const proCatalogue = require('../config/proVoices');

const { findActiveVoice, findActiveCustomVoice, findStandIn, isDormantDefault, standInOf, switchOffDormantVoice, wasChosen } = activeBrandVoice;

/**
 * Round 4 (follow-up): the voice an avatar writes under for its samples and
 * test (activeBrandVoice.findAvatarVoice): the voice switched on, else the
 * most recently updated unlocked voice, else none. Lean voice or null.
 */
async function avatarVoiceOf(workspaceId) {
  return activeBrandVoice.findAvatarVoice(workspaceId);
}

/**
 * Tracer fix: the voice's own-perspective rule for an avatar's Never use is
 * ENFORCED only when that voice is switched on (it shapes every article that
 * uses the workspace default). A switched-off fallback voice only applies to
 * articles that pick it, so its rule is a warning on the page, not a refusal.
 */
function enforcedVoice(found) {
  if (!found || found.switchedOff || !found.voice) return {};
  return { perspective: found.voice.settings?.perspective, voiceName: found.voice.name };
}
// Round 3 (M8, test box): previews are checked against the voice's word
// lists, perspective and sentence style, and repaired once when a banned word
// survives. The samples and the test box use the workspace's own topic.
const {
  checkVoiceOutput, buildRepairPrompt, pronounBan, ownWordsKeptLine, tidyVocabulary,
} = require('../services/voiceOutputCheck');
const { workspaceTopic, chosenAvatarTopic, genericTextFor, sampleRequestFor, MAX_TOPIC_CHARS } = require('../services/workspaceTopic');
// Round 4 (M5, M8): the client's facts a test rewrite must keep.
const { missingFacts, factsOf, factsRepairLine } = require('../services/voiceFactsCheck');
// Round 3 (7.3a): draft a voice from a URL (SSRF guarded) or pasted text.
const draftSource = require('../services/voiceDraftSource');

// /api/rewrite runs on the writing-engine's `compact` role (models.json).
// The usage SSE event carries the actual serving model; this is the fallback.
const REWRITE_DEFAULT_MODEL = 'google/gemini-2.5-flash-lite';

// Workspace resolved by permissions middleware (req.workspace).

/* ── Test rate limit ──────────────────────────────────────────────────── */
// 10 tests per user per 4 hours, shared by the brand voice and avatar tests.

const TEST_RATE_LIMIT = 10;
const TEST_RATE_WINDOW_MS = 4 * 60 * 60 * 1000; // 4 hours

function testWindowFilter(userId) {
  return { userId, createdAt: { $gte: new Date(Date.now() - TEST_RATE_WINDOW_MS) } };
}

/**
 * The user's test allowance right now: tests used in the window, the exact
 * number left, and resetAt, when the oldest of them leaves the window (one
 * more test opens then; null when none is used).
 */
async function getTestUsage(userId) {
  const filter = testWindowFilter(userId);
  const [used, oldest] = await Promise.all([
    BrandVoiceTestLog.countDocuments(filter),
    BrandVoiceTestLog.findOne(filter).sort({ createdAt: 1 }).select('createdAt').lean(),
  ]);
  return {
    allowed: used < TEST_RATE_LIMIT,
    remaining: Math.max(0, TEST_RATE_LIMIT - used),
    limit: TEST_RATE_LIMIT,
    used,
    windowHours: TEST_RATE_WINDOW_MS / (60 * 60 * 1000),
    resetAt: oldest?.createdAt
      ? new Date(new Date(oldest.createdAt).getTime() + TEST_RATE_WINDOW_MS).toISOString()
      : null,
  };
}

/** Give a slot back: the test produced no text (it is not charged either). */
async function releaseTestSlot(logId) {
  if (!logId) return;
  try {
    await BrandVoiceTestLog.deleteOne({ _id: logId });
  } catch (err) {
    console.error('[brand-voice] could not release a test slot:', err.message);
  }
}

/**
 * Take one test slot before the AI runs. Each request counts only the logs up
 * to its own, so two tests sent at the same moment can't both take the last
 * slot. usage is read after the slot is taken, so its remaining is exact.
 * @returns {{ ok: boolean, logId?: any, usage: object }}
 */
async function reserveTestSlot(userId) {
  const before = await getTestUsage(userId);
  if (!before.allowed) return { ok: false, usage: before };
  const log = await BrandVoiceTestLog.create({ userId });
  const rank = await BrandVoiceTestLog.countDocuments({ ...testWindowFilter(userId), _id: { $lte: log._id } });
  if (rank > TEST_RATE_LIMIT) {
    await releaseTestSlot(log._id);
    return { ok: false, usage: await getTestUsage(userId) };
  }
  return { ok: true, logId: log._id, usage: await getTestUsage(userId) };
}

// A real rate limit (not a plan limit), so 429 with Retry-After. Its own code
// (and remaining: 0) tells it apart from the app-wide limiter's 429.
function sendTestLimitReached(res, usage) {
  if (usage.resetAt) {
    const seconds = Math.ceil((Date.parse(usage.resetAt) - Date.now()) / 1000);
    res.set('Retry-After', String(Math.max(1, seconds)));
  }
  return res.status(429).json({
    error: `Test limit reached. You can run ${TEST_RATE_LIMIT} tests every ${usage.windowHours} hours.`,
    code: 'TEST_LIMIT_REACHED',
    remaining: 0,
    limit: usage.limit,
    used: usage.used,
    resetAt: usage.resetAt,
  });
}

/* ── Credit costs shown before a run ──────────────────────────────────── */

// Credits `action` costs this org now: 0 with no org, no plan config, or the
// plan's deduction flag off. Mirrors creditGate / creditService.chargeAction.
async function actionCost(orgId, action) {
  if (!orgId) return 0;
  try {
    const { tier, config } = await tierService.getOrgTierConfig(orgId);
    if (!config || !creditService.isFeatureEnabled(config, action)) return 0;
    return resolveCredits(action, { tier });
  } catch {
    return 0;
  }
}

/**
 * What each brand voice AI action costs this workspace, resolved the way it is
 * charged: through the credit gate's org (with its personal-org fallback).
 * The automatic avatar samples are free previews (creditCosts avatarCreate is
 * inactive, Dec 2026), so avatarSamples is always 0. The key stays for older
 * clients that still read it.
 */
async function resolveBrandVoiceCosts(workspace) {
  let testOrgId = null;
  try {
    testOrgId = await resolveOrgId(workspace);
  } catch {
    testOrgId = null;
  }
  const [brandVoiceTest, avatarTest] = await Promise.all([
    actionCost(testOrgId, 'brandVoiceTest'),
    actionCost(testOrgId, 'avatarTest'),
  ]);
  return { brandVoiceTest, avatarTest, avatarSamples: 0 };
}

/* ── Input validation helpers ────────────────────────────────────────── */

const MAX_TEST_WORDS = 150;

function countWords(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

const SLIDER_KEYS = ['formality', 'warmth', 'humor', 'technicality'];
const PERSPECTIVE_VALUES = ['you', 'we', 'they'];
const SENTENCE_STYLE_VALUES = ['short', 'mixed', 'detailed'];

const FORMATTING_HABIT_KEYS = ['questions-as-headings', 'short-paragraphs', 'numbered-lists', 'bold-openers', 'no-intro-filler'];

// Type checks for voice settings. Returns null when valid, or an error string.
// The word lists are checked by validateWordList (normalizeVoiceSettings).
function validateBrandVoiceSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return 'settings must be an object';
  }
  for (const key of SLIDER_KEYS) {
    if (settings[key] === undefined) continue;
    const v = settings[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) {
      return `${key} must be a number between 0 and 100`;
    }
  }
  if (settings.perspective !== undefined && !PERSPECTIVE_VALUES.includes(settings.perspective)) {
    return `perspective must be one of: ${PERSPECTIVE_VALUES.join(', ')}`;
  }
  if (settings.sentenceStyle !== undefined && !SENTENCE_STYLE_VALUES.includes(settings.sentenceStyle)) {
    return `sentenceStyle must be one of: ${SENTENCE_STYLE_VALUES.join(', ')}`;
  }
  if (settings.formattingHabits !== undefined) {
    if (!Array.isArray(settings.formattingHabits) || !settings.formattingHabits.every((s) => typeof s === 'string')) {
      return 'formattingHabits must be an array of strings';
    }
  }
  return null;
}

/* ── Names and word lists (Brand Voice QA D7, voices and avatars) ─────── */
// Names: trimmed, 1 to 60 characters. Word lists: split on commas and new
// lines, trimmed, de-duplicated without regard to case, 40 characters per
// entry, 30 entries per list. A word can't be in both lists, and a never-use
// list can't hold the perspective's own words.

const NAME_MAX_CHARS = 60;
const WORD_MAX_CHARS = 40;
const WORD_LIST_MAX = 30;

const PERSPECTIVE_WORDS = {
  you: ['you', 'your', 'yours', 'yourself'],
  we: ['we', 'our', 'ours', 'us'],
  they: ['they', 'their', 'them'],
};

// The editors' own labels, so a message names the list the user sees.
const VOICE_LIST_LABELS = { use: 'Always use', avoid: 'Never use' };
const AVATAR_LIST_LABELS = { use: 'Always uses', avoid: 'Never uses' };

const charCount = (s) => [...s].length;
const clip = (s) => (charCount(s) > WORD_MAX_CHARS ? `${[...s].slice(0, WORD_MAX_CHARS).join('')}...` : s);

/** Trim and check a voice or avatar name. Returns { value } or { error }. */
function validateName(raw) {
  if (typeof raw !== 'string') return { error: 'Name must be text.' };
  const value = raw.replace(/\s+/g, ' ').trim();
  if (!value) return { error: "Name can't be empty." };
  if (charCount(value) > NAME_MAX_CHARS) return { error: `Name must be ${NAME_MAX_CHARS} characters or fewer.` };
  return { value };
}

/** Split, tidy and size-check one word list (null = empty). Returns { value } or { error }. */
function validateWordList(raw, label) {
  if (raw === null) return { value: [] };
  const list = typeof raw === 'string' ? [raw] : raw;
  if (!Array.isArray(list) || !list.every((w) => typeof w === 'string')) {
    return { error: `${label} must be a list of words or phrases.` };
  }
  const value = normalizeWordList(list);
  const tooLong = value.find((w) => charCount(w) > WORD_MAX_CHARS);
  if (tooLong) {
    return { error: `"${clip(tooLong)}" is too long for ${label}. Use ${WORD_MAX_CHARS} characters or fewer.` };
  }
  if (value.length > WORD_LIST_MAX) {
    return { error: `${label} can have up to ${WORD_LIST_MAX} words or phrases.` };
  }
  return { value };
}

/**
 * A word in both lists, or a never-use word the perspective has to write.
 * `perspectiveNote` explains whose perspective it is. Returns an error or null.
 */
function vocabularyConflict(useWords, avoidWords, perspective, labels, perspectiveNote) {
  // Tracer fix: "US" in capitals is the country, its own word: never the
  // pronoun "us" (not a clash with "us", never a perspective word).
  const key = (w) => (w.trim() === 'US' ? 'US' : w.toLowerCase());
  const useKeys = new Set(useWords.map(key));
  const both = avoidWords.find((w) => useKeys.has(key(w)));
  if (both) return `"${both}" can't be in both ${labels.use} and ${labels.avoid}.`;
  const own = PERSPECTIVE_WORDS[perspective] || [];
  const needed = avoidWords.find((w) => own.includes(key(w)));
  if (needed) return `"${needed}" can't be in ${labels.avoid}. ${perspectiveNote}`;
  return null;
}

/**
 * Check voice settings like a save does and merge them over `base` (the
 * saved settings, or the defaults for a draft). Sliders are rounded to whole
 * numbers (the engine's voice rules take integers), habits keep known keys
 * once, and the word lists are split and de-duplicated.
 * @returns {{ settings?: object, error?: string }}
 */
function normalizeVoiceSettings(input, base) {
  const typeErr = validateBrandVoiceSettings(input);
  if (typeErr) return { error: typeErr };

  const src = { ...DEFAULT_SETTINGS, ...(base || {}) };
  const out = {
    formality: src.formality,
    warmth: src.warmth,
    humor: src.humor,
    technicality: src.technicality,
    perspective: src.perspective,
    sentenceStyle: src.sentenceStyle,
    formattingHabits: [...(src.formattingHabits || [])],
    useWords: [...(src.useWords || [])],
    avoidWords: [...(src.avoidWords || [])],
  };
  for (const key of SLIDER_KEYS) {
    if (input[key] !== undefined) out[key] = Math.round(input[key]);
  }
  if (input.perspective !== undefined) out.perspective = input.perspective;
  if (input.sentenceStyle !== undefined) out.sentenceStyle = input.sentenceStyle;
  if (input.formattingHabits !== undefined) {
    out.formattingHabits = [...new Set(input.formattingHabits)].filter((h) => FORMATTING_HABIT_KEYS.includes(h));
  }
  for (const [key, label] of [['useWords', VOICE_LIST_LABELS.use], ['avoidWords', VOICE_LIST_LABELS.avoid]]) {
    if (input[key] === undefined) {
      // Not sent: keep the saved list, tidied (sizes are not re-checked here).
      out[key] = normalizeWordList(out[key]);
      continue;
    }
    const checked = validateWordList(input[key], label);
    if (checked.error) return { error: checked.error };
    out[key] = checked.value;
  }
  const conflict = vocabularyConflict(out.useWords, out.avoidWords, out.perspective,
    VOICE_LIST_LABELS, `The perspective is "${out.perspective}".`);
  if (conflict) return { error: conflict };
  return { settings: out };
}

const AVATAR_PLAIN_FIELDS = ['emoji', 'avatarIconId', 'role', 'experience', 'tagline', 'traits',
  'writingQuirks', 'openingStyle', 'sample', 'background'];

// The avatar's tone overrides: the brand voice's four sliders, same 0 to 100
// scale (UX pass, issue 24: technicality joined the other three).
const TONE_OVERRIDE_KEYS = ['formality', 'warmth', 'humor', 'technicality'];

/**
 * The avatar fields in `body`, checked and tidied: name and vocabulary by D7,
 * tone overrides rounded to whole numbers. `perspective` is the active
 * voice's: an avatar inherits it, so its never-use list can't hold that
 * perspective's own words. `current` is the saved avatar, for a partial
 * vocabulary or tone update. Run validateAvatarInput first (types).
 * @returns {{ values?: object, error?: string }} values holds only the fields sent
 */
function normalizeAvatarFields(body, { perspective, voiceName, current } = {}) {
  const values = {};
  if (body.name !== undefined) {
    const checked = validateName(body.name);
    if (checked.error) return { error: checked.error };
    values.name = checked.value;
  }
  if (body.vocabulary !== undefined) {
    const saved = current?.vocabulary || {};
    const uses = body.vocabulary.uses !== undefined
      ? validateWordList(body.vocabulary.uses, AVATAR_LIST_LABELS.use)
      : { value: normalizeWordList(saved.uses) };
    if (uses.error) return { error: uses.error };
    const avoids = body.vocabulary.avoids !== undefined
      ? validateWordList(body.vocabulary.avoids, AVATAR_LIST_LABELS.avoid)
      : { value: normalizeWordList(saved.avoids) };
    if (avoids.error) return { error: avoids.error };
    const who = voiceName ? `The voice "${voiceName}"` : 'The voice in use';
    const conflict = vocabularyConflict(uses.value, avoids.value, perspective,
      AVATAR_LIST_LABELS, `${who} writes as "${perspective}".`);
    if (conflict) return { error: conflict };
    values.vocabulary = { uses: uses.value, avoids: avoids.value };
  }
  if (body.toneOverrides !== undefined) {
    const saved = current?.toneOverrides || {};
    const tone = {};
    for (const key of TONE_OVERRIDE_KEYS) {
      const v = body.toneOverrides[key] !== undefined ? body.toneOverrides[key] : saved[key];
      tone[key] = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null;
    }
    values.toneOverrides = tone;
  }
  for (const key of AVATAR_PLAIN_FIELDS) {
    if (body[key] !== undefined) values[key] = body[key];
  }
  return { values };
}

// Validate that `id` is a well-formed ObjectId. Sends 400 and returns false if not.
function ensureValidObjectId(res, id, label) {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ error: `Invalid ${label}` });
    return false;
  }
  return true;
}

// If err is a Mongoose ValidationError/CastError, sends 400 and returns true.
// Round 3 trace (D5): a VersionError (another write to the same avatar landed
// first) is a conflict: 409 AVATAR_CHANGED, never a 500.
function handleMongooseError(res, err) {
  if (err instanceof mongoose.Error.VersionError) {
    res.status(409).json({ error: AVATAR_CHANGED_MESSAGE, code: 'AVATAR_CHANGED' });
    return true;
  }
  if (err instanceof mongoose.Error.ValidationError) {
    res.status(400).json({ error: err.message });
    return true;
  }
  if (err instanceof mongoose.Error.CastError) {
    res.status(400).json({ error: `Invalid ${err.path || 'id'} format` });
    return true;
  }
  return false;
}

// Validates the parts of the avatar input that generateAvatarMarkdown calls
// array methods on (traits, vocabulary.*). Returns null if valid, else error string.
const AVATAR_STRING_FIELDS = ['name', 'emoji', 'role', 'experience', 'tagline',
  'writingQuirks', 'openingStyle', 'sample', 'background'];

function validateAvatarInput(body) {
  if (body.traits !== undefined) {
    if (!Array.isArray(body.traits) || !body.traits.every((s) => typeof s === 'string')) {
      return 'traits must be an array of strings';
    }
  }
  if (body.vocabulary !== undefined) {
    // uses / avoids are checked (and split, trimmed, de-duplicated) by
    // validateWordList in normalizeAvatarFields.
    const v = body.vocabulary;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      return 'vocabulary must be an object';
    }
  }
  if (body.toneOverrides !== undefined) {
    const t = body.toneOverrides;
    if (typeof t !== 'object' || t === null || Array.isArray(t)) {
      return 'toneOverrides must be an object';
    }
    for (const k of TONE_OVERRIDE_KEYS) {
      const n = t[k];
      if (n !== undefined && n !== null) {
        if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 100) {
          return `toneOverrides.${k} must be a number from 0 to 100, or null`;
        }
      }
    }
  }
  for (const k of AVATAR_STRING_FIELDS) {
    if (body[k] !== undefined && typeof body[k] !== 'string') {
      return `${k} must be a string`;
    }
  }
  return null;
}

/* ── Voice guides for tests and samples ───────────────────────────────── */

// The guide an editor AI run gets for a saved voice and avatar (either may be
// null) is the engine push's own builder: sessionVoicePayload (sessionVoice,
// contract C1). It is regenerated from their current settings and cleans the
// word lists across voice and avatar (an avatar's always-use word the voice
// bans is dropped, and so is a never-use word the voice's perspective needs).
// The tests and the samples call it directly, for its guide (content) and its
// rules (round 3: the output check), so they read exactly what the editor reads.

// Model-facing rules shared by the tests and the automatic samples. The
// samples (D3) use always-use words only where they fit and never invent a
// fact to fit one in. A test must show every always-use word (round 3 trace,
// N5): its prompt asks for each one at least once and never says "leave it
// out" (the two lines used to contradict each other).
// ce10 (agency report, Dec 10): both test rewrites packed all 9 always-use
// words into three paragraphs and added features the source never named
// ("study guides", "spaced repetition"). The words are optional now: at most
// once each, only for something the text already talks about, plain words.
const USE_WHERE_THEY_FIT = 'Always-use words are optional. Use one only where the text already talks about that thing, at most once each, as a plain word (never in quotation marks). Leaving most of them out is fine. Never add a sentence, a feature or a claim just to fit one in.';

function sharedVoiceRules({ mustUse }) {
  return [
    // Round 4 (M8): "Never use wins" across the voice's and the writer's lists.
    'Never write a word or phrase from a never-use list, in any form. No exceptions, even if a list says to always use it: Never use wins.',
    // Round 4 (M5): "heads-up" was forced into a client's text. A test uses
    // the always-use words where they fit; it never adds a sentence for one.
    mustUse
      ? USE_WHERE_THEY_FIT
      : 'Use each always-use word or phrase only where it fits naturally. If one does not fit, leave it out.',
  ];
}

/**
 * The rules a preview is checked against (voiceOutputCheck), from the
 * settings of a draft voice: the same fields sessionVoicePayload's rules carry.
 */
function rulesFromSettings(settings) {
  const s = settings || {};
  return {
    perspective: s.perspective,
    sentenceStyle: s.sentenceStyle,
    humor: s.humor,
    useWords: normalizeWordList(s.useWords),
    avoidWords: normalizeWordList(s.avoidWords),
    // ce10: the habits a short sample can show (questions as headings, short paragraphs).
    habits: Array.isArray(s.formattingHabits) ? [...s.formattingHabits] : [],
  };
}

// Round 3 test box: the humor slider as something a model can act on ("humor
// 75 gave no wit"). Bands match the guide's (<= 25, <= 45, <= 55, <= 75).
function humorRule(humor) {
  if (typeof humor !== 'number') return '';
  if (humor <= 25) return 'Humor: none. No jokes or playful asides.';
  if (humor <= 55) return 'Humor: at most one light touch, only where it fits.';
  if (humor <= 75) return 'Humor: include at least one light, witty line (a wry aside or a playful comparison). It must not add a fact or a claim.';
  return 'Humor: make it clearly witty, with two or more playful lines. None of them may add a fact or a claim.';
}

// Round 3 test box: "Long & detailed" shortened a 75-word text to 57 words.
function lengthRule(sentenceStyle, mode) {
  if (mode !== 'rewrite') return '';
  if (sentenceStyle === 'detailed') {
    return 'Length: at least as long as the user\'s text, in fuller sentences (about 18 to 28 words each on average). Add detail by explaining what the text already says, never by adding facts.';
  }
  if (sentenceStyle === 'short') return 'Length: about as long as the user\'s text or shorter, in sentences of 12 words or fewer on average.';
  return 'Length: about as long as the user\'s text.';
}

/**
 * The always-use and never-use lines a preview prompt repeats at its end.
 * D1: only a base pronoun of another person bans every form of it; a banned
 * contraction of the voice's own person ("let's" in a "we" voice) bans only
 * itself, and the prompt says the voice keeps its own pronouns.
 */
function wordListRules(rules, { mustUse }) {
  const lines = [];
  const avoid = Array.isArray(rules?.avoidWords) ? rules.avoidWords : [];
  const use = Array.isArray(rules?.useWords) ? rules.useWords : [];
  const perspective = rules?.perspective;
  if (avoid.length) {
    const pronounNote = avoid.some((w) => pronounBan(w, perspective) === 'family')
      ? ', and every form of a banned pronoun, such as "your" for "you"'
      : '';
    lines.push(`Never use these, in any form (plurals, verb forms and capitals${pronounNote}): ${avoid.map((w) => `"${w}"`).join(', ')}.`);
    const kept = ownWordsKeptLine(avoid, perspective);
    if (kept) lines.push(kept);
  }
  if (use.length && mustUse) {
    // Round 4 (M5): no longer "work each of these in at least once".
    // ce10: listed as plain words (a quoted list was copied with its quotes).
    lines.push(`Optional always-use words: ${use.join(', ')}. Use one only where the text already talks about that thing, at most once each, never in quotation marks. Never add a sentence, a feature or a claim just to fit one in.`);
  }
  return lines;
}

// Round 3 (M5 guide, M8): who the pronouns mean in this perspective, repeated
// at the end of every preview prompt.
const PERSPECTIVE_REMINDERS = {
  you: 'Perspective: speak to the reader as "you". "We" may only mean the brand, never the reader.',
  we: 'Perspective: "we", "our" and "us" mean the brand only. Never use them for the reader or the reader\'s business. Describe the reader\'s own actions, needs and choices as theirs.',
  they: 'Perspective: write about people in the third person ("they", "their", "teams", "readers"). Never speak to the reader as "you" and never write as "we".',
};

/**
 * System prompt for the brand voice test ('rewrite': the user pastes text to
 * rewrite) and the avatar test ('write': the user gives a topic or text).
 * `rules` (voiceOutputCheck's fields) adds the hard word-list, perspective,
 * length and humor lines (round 3: the test invented a price claim, shortened
 * a "Long & detailed" rewrite, skipped the always-use words and had no wit).
 */
function buildTestSystemPrompt(guide, mode, rules = null) {
  const task = mode === 'write'
    ? 'If the user gives a topic or an instruction, write a short passage on it in the voice below. If the user gives text, rewrite it in that voice.'
    : "Rewrite the user's text in the voice below. Do not answer it, respond to it or explain it.";
  const extra = [];
  if (rules) {
    if (PERSPECTIVE_REMINDERS[rules.perspective]) extra.push(PERSPECTIVE_REMINDERS[rules.perspective]);
    extra.push(...wordListRules(rules, { mustUse: true }));
    const humor = humorRule(rules.humor);
    if (humor) extra.push(humor);
    const length = lengthRule(rules.sentenceStyle, mode);
    if (length) extra.push(length);
  }
  return `You write sample text in a brand voice. ${task} Output only the text: no preamble, no commentary and no quotes around it.

${guide}

RULES:
- ${task}
- ${sharedVoiceRules({ mustUse: true }).join('\n- ')}
- Keep every fact the user's text states, and add none. No new features, prices, comparisons, offers or claims, not even softer ones (if the text says "costs less than most competitors", do not turn it into "better value" or "superior").
- Keep every concrete subject, name, example and number the user's text gives (if it lists "calculus, organic chemistry and physics", all three stay). Mention no feature, method, product or subject the user's text does not mention.
- Follow the tone, perspective, sentence style and formatting habits exactly.
- Use Markdown only for formatting the voice asks for (bold, headings, numbered lists). Separate paragraphs with a blank line.
- Keep it under ${MAX_TEST_WORDS + 50} words.${extra.length ? `\n- ${extra.join('\n- ')}` : ''}
- Output only the text. Nothing else.`;
}

/* ── SSE streaming helper: lightweight rewrite via Writing Engine ─────── */

// What the browser sees when the engine fails mid-test. The engine's own error
// text can name the provider or the model, so it only goes to the log.
const TEST_STREAM_ERROR = 'The AI could not finish this test. Please try again.';

/**
 * Stream one /api/rewrite run to the browser as SSE.
 *
 * Only the text is forwarded (D10): the engine's usage event carries the
 * serving model and token counts, so it is read for the cost ledger and never
 * passed on, and an engine error reaches the browser as a plain message.
 * `firstEvent`, when given, is sent before the text (the test quota).
 * `beforeEnd({ delivered })`, when given, runs after the text and before the
 * stream ends (the caller charges or gives the slot back there, so a count or
 * balance the page reads right after the stream is already right). An event it
 * returns is sent last. Its errors are logged, never thrown.
 *
 * Throws before the stream starts (engine down or refused) so the caller can
 * answer with JSON. After that it never throws.
 * @returns {Promise<{ delivered: boolean, clientGone: boolean, error: string|null }>}
 *   delivered: some text reached the browser (the caller charges only then).
 */
async function streamRewriteResponse(req, res, systemPrompt, userInput, { firstEvent, beforeEnd } = {}) {
  const abortCtrl = new AbortController();
  let clientGone = false;
  // The response closing before we end it is the real disconnect signal;
  // req 'close' has already passed once express.json() read the body.
  onClientGone(req, res, () => {
    clientGone = true;
    abortCtrl.abort();
  });

  const apiRes = await fetch(`${writingEngine.WRITING_ENGINE_URL}/api/rewrite`, {
    method: 'POST',
    headers: {
      ...writingEngine.engineHeaders(),
      ...(process.env.REWRITE_SECRET && { 'X-Rewrite-Secret': process.env.REWRITE_SECRET }),
    },
    body: JSON.stringify({
      systemPrompt,
      userMessage: userInput,
      maxTokens: 1000,
    }),
    signal: abortCtrl.signal,
  });

  if (!apiRes.ok) {
    const errText = await apiRes.text().catch(() => '');
    throw new Error(`Writing Engine rewrite error (${apiRes.status}): ${errText}`);
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  // Returns whether the event was written (false once the client has left).
  const send = (event) => {
    if (clientGone) return false;
    res.write(`data: ${JSON.stringify(event)}\n\n`);
    return true;
  };
  if (firstEvent) send(firstEvent);

  const reader = apiRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let delivered = false;
  let usage = null;
  let servingModel = '';
  let streamError = null;
  // The whole text, for the voice check that runs before the stream ends.
  let fullText = '';

  const handleLine = (line) => {
    if (!line.startsWith('data: ')) return;
    const payload = line.slice(6).trim();
    if (!payload || payload === '[DONE]' || payload[0] !== '{') return;
    let ev;
    try {
      ev = JSON.parse(payload);
    } catch {
      return; // malformed event: skip
    }
    if (ev.type === 'text_delta' && typeof ev.textDelta === 'string' && ev.textDelta) {
      fullText += ev.textDelta;
      // Re-serialized with only these two fields: nothing else reaches the browser.
      if (send({ type: 'text_delta', textDelta: ev.textDelta })) delivered = true;
    } else if (ev.type === 'usage' && ev.usage) {
      usage = ev.usage;
      if (ev.model) servingModel = ev.model;
    } else if (ev.type === 'error') {
      streamError = String(ev.message || 'unknown engine error');
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) handleLine(line);
    }
    if (buffer) handleLine(buffer);
  } catch (streamErr) {
    if (!clientGone && !abortCtrl.signal.aborted) streamError = streamErr.message;
  }

  if (usage) {
    costLedger.recordForWorkspace({
      action: 'voice_test',
      model: servingModel || REWRITE_DEFAULT_MODEL,
      tokensIn: usage.input_tokens || 0,
      tokensOut: usage.output_tokens || 0,
      workspaceId: req.workspace?._id,
      organizationId: req.creditContext?.orgId,
      userId: req.user?.userId,
    });
  }

  if (streamError) {
    console.error('[brand-voice] rewrite stream failed:', streamError);
    send({ type: 'error', message: TEST_STREAM_ERROR });
  }
  if (beforeEnd) {
    try {
      // `send` lets the caller add events (the voice check, a repaired text)
      // before the stream ends; `signal` stops its own AI call if the client left.
      const lastEvent = await beforeEnd({
        delivered, text: fullText, send, signal: abortCtrl.signal, clientGone: () => clientGone,
      });
      if (lastEvent) send(lastEvent);
    } catch (err) {
      console.error('[brand-voice] could not settle the test run:', err.message);
    }
  }
  if (!clientGone) res.write('data: [DONE]\n\n');
  res.end();
  return { delivered, clientGone, error: streamError };
}

/* ── Preview generation (comparison + sample) ────────────────────────── */

const PREVIEW_REGEN_LIMIT = 10;
const PREVIEW_REGEN_WINDOW_MS = 60 * 60 * 1000; // 1 hour

/**
 * `rules` (round 3, M8): the session rules (voice + avatar word lists and the
 * voice's perspective), repeated as hard lines at the end. The samples used to
 * hold "you" and "your" from a voice that bans them.
 */
function buildPreviewSystemPrompt(markdownContent, rules = null) {
  const extra = [];
  if (rules) {
    if (PERSPECTIVE_REMINDERS[rules.perspective]) extra.push(PERSPECTIVE_REMINDERS[rules.perspective]);
    extra.push(...wordListRules(rules, { mustUse: false }));
  }
  return `You write sample text in a brand voice and writer persona. Output only the text: no preamble, no commentary and no quotes around it.

${markdownContent}

RULES:
- Write in the voice and persona above. Do not explain or comment on the task.
- ${sharedVoiceRules({ mustUse: false }).join('\n- ')}
- Never invent facts, statistics, features, prices or claims.
- Follow the tone, perspective and sentence style exactly.
- Write plain text with no Markdown. Keep it under 150 words.${extra.length ? `\n- ${extra.join('\n- ')}` : ''}
- Output only the text. Nothing else.`;
}

/**
 * Read an SSE stream and collect the full text.
 *
 * When costCtx ({ action, workspaceId, userId?, organizationId?, metadata? })
 * is provided, the stream's `usage` event (forwarded by the engine's /rewrite
 * handler) is recorded to the AI cost ledger — fire-and-forget.
 */
async function collectStreamText(response, costCtx = null) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let streamError = null;
  let usage = null;
  let servingModel = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const payload = line.slice(6).trim();
      if (payload === '[DONE]') continue;
      try {
        const parsed = JSON.parse(payload);
        if (parsed.type === 'text_delta' && typeof parsed.textDelta === 'string') {
          text += parsed.textDelta;
        } else if (parsed.type === 'usage' && parsed.usage) {
          usage = parsed.usage;
          if (parsed.model) servingModel = parsed.model;
        } else if (parsed.type === 'error') {
          streamError = parsed.message || 'Unknown stream error';
          console.error('[brand-voice] SSE stream error:', streamError);
        }
      } catch { /* skip */ }
    }
  }

  if (costCtx && usage) {
    costLedger.recordForWorkspace({
      action: costCtx.action,
      model: servingModel || REWRITE_DEFAULT_MODEL,
      tokensIn: usage.input_tokens || 0,
      tokensOut: usage.output_tokens || 0,
      workspaceId: costCtx.workspaceId,
      organizationId: costCtx.organizationId,
      userId: costCtx.userId,
      metadata: costCtx.metadata || {},
    });
  }

  if (!text && streamError) {
    throw new Error(`Writing Engine stream error: ${streamError}`);
  }
  return text.trim();
}

/**
 * Run a single generation via Writing Engine /api/rewrite (no session, no
 * tools) with a ready system prompt. Returns the collected text ('' when the
 * stream had none); throws when the engine refuses.
 */
async function rewriteOnce(systemPrompt, userMessage, signal, costCtx = null) {
  const t0 = Date.now();
  const response = await fetch(`${writingEngine.WRITING_ENGINE_URL}/api/rewrite`, {
    method: 'POST',
    headers: {
      ...writingEngine.engineHeaders(),
      ...(process.env.REWRITE_SECRET && { 'X-Rewrite-Secret': process.env.REWRITE_SECRET }),
    },
    body: JSON.stringify({ systemPrompt, userMessage, maxTokens: 1000 }),
    signal,
  });
  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Rewrite API error (${response.status}): ${errText}`);
  }
  console.log(`[brand-voice]   rewrite API responded: ${Date.now() - t0}ms`);
  const text = await collectStreamText(response, costCtx);
  console.log(`[brand-voice]   collected: ${Date.now() - t0}ms (${text.length} chars)`);
  return text;
}

/** One sample generation in the voice + avatar guide. */
async function generateOnePreview(markdownContent, userMessage, signal, costCtx = null, rules = null) {
  return rewriteOnce(buildPreviewSystemPrompt(markdownContent, rules), userMessage, signal, costCtx);
}

const bannedHits = (check) => check.bannedFound.reduce((n, b) => n + b.count, 0);

/**
 * Round 4 (M5, M8): the repair prompt for what the first text got wrong: the
 * never-use words (voiceOutputCheck.buildRepairPrompt) and the client's facts
 * it dropped (voiceFactsCheck), in one call when both apply. `input` is the
 * user's text, quoted so the facts can be stated as the user did.
 */
function buildFixPrompt(guide, banned, missing, { perspective, input } = {}) {
  const factsLine = factsRepairLine(missing);
  const source = missing.length && input ? `\nThe user's text, for its facts:\n"""${String(input).slice(0, 2000)}"""` : '';
  if (banned.length) {
    const base = buildRepairPrompt(guide, banned, { perspective });
    if (!factsLine) return base;
    const cut = base.indexOf('\n\nThe brand voice, for reference:');
    const head = cut >= 0 ? base.slice(0, cut) : base;
    const tail = cut >= 0 ? base.slice(cut) : '';
    return `${head}\n${factsLine}${source}${tail}`;
  }
  return [
    'You fix one problem in a short text: it dropped facts the user\'s text states.',
    factsLine,
    'Change only what you must to state them again. Keep every other sentence word for word.',
    'Keep the tone, the length and the formatting. Add no new fact, claim or offer.',
    'Output only the fixed text. No preamble, no comments, no quotes.',
  ].join('\n') + `${source}\n\nThe brand voice, for reference:\n\n${guide}`;
}

/**
 * Round 3 (M8): check a preview against the rules and, when a never-use word
 * survived, repair it ONCE. Round 4 (M5, M8): with the user's text (`input`),
 * the client's facts it states are checked too (voiceFactsCheck), and the one
 * repair also asks to keep the lost ones (one call when both apply).
 *
 * The repair is our cost (cost ledger), never the user's: no credit is
 * charged for it. It is kept only when it is not worse on either count
 * (banned words, facts lost), better on at least one, and not much shorter;
 * otherwise the first text stays.
 *
 * check.facts = { total, missing }: how many facts the user's text states,
 * and the ones the returned text still does not (as the user wrote them).
 * @returns {Promise<{ text: string, check: object, repaired: boolean, repairFailed: boolean }>}
 *   repairFailed: a banned word or a lost fact is still in the returned text.
 */
async function checkAndRepair({ text, guide, rules, inputWords, input, signal, costCtx, onRepairStart }) {
  const total = input ? factsOf(input).length : 0;
  // Tracer fix: repairedWords / repairedFacts say what the one repair fixed,
  // so the page words each row from it (a facts-only repair removed no word).
  const withFacts = (check, out) => ({
    ...check, facts: { total, missing: input ? missingFacts(input, out) : [] }, repairedWords: [], repairedFacts: [],
  });
  // ce10: brand words never in quotation marks, never twice in a row
  // (deterministic, before the check; the page gets the tidied text).
  const tidy = tidyVocabulary(text, rules?.useWords, input);
  const tidied = tidy.text !== text;
  text = tidy.text;
  const check = withFacts(checkVoiceOutput(text, rules, { inputWords, input }), text);
  if (check.bannedFound.length === 0 && check.facts.missing.length === 0) {
    return { text, check, repaired: false, repairFailed: false, tidied };
  }
  if (onRepairStart) onRepairStart(check.bannedFound, check.facts.missing);
  let fixed = '';
  try {
    // D1: the voice's own person is never banned by a contraction of it.
    fixed = await rewriteOnce(buildFixPrompt(guide, check.bannedFound, check.facts.missing, { perspective: rules?.perspective, input }), text, signal,
      costCtx ? { ...costCtx, metadata: { ...(costCtx.metadata || {}), repair: true } } : null);
  } catch (err) {
    console.error('[brand-voice] repair pass failed:', err.message);
  }
  if (!fixed) return { text, check, repaired: false, repairFailed: true, tidied };
  fixed = tidyVocabulary(fixed, rules?.useWords, input).text;
  const fixedCheck = withFacts(checkVoiceOutput(fixed, rules, { inputWords, input }), fixed);
  const tooShort = fixedCheck.sentences.words < Math.floor(check.sentences.words * 0.6);
  const banned0 = bannedHits(check);
  const banned1 = bannedHits(fixedCheck);
  const lost0 = check.facts.missing.length;
  const lost1 = fixedCheck.facts.missing.length;
  const notWorse = banned1 <= banned0 && lost1 <= lost0;
  const better = banned1 < banned0 || lost1 < lost0;
  if (tooShort || !notWorse || !better) {
    return { text, check, repaired: false, repairFailed: true, tidied };
  }
  const stillBanned = new Set(fixedCheck.bannedFound.map((b) => b.word));
  const stillLost = new Set(fixedCheck.facts.missing);
  return {
    text: fixed,
    check: {
      ...fixedCheck,
      repairedWords: check.bannedFound.map((b) => b.word).filter((w) => !stillBanned.has(w)),
      repairedFacts: check.facts.missing.filter((f) => !stillLost.has(f)),
    },
    repaired: true,
    repairFailed: fixedCheck.bannedFound.length > 0 || lost1 > 0,
  };
}

/**
 * Generate comparison + sample preview texts for an avatar.
 * Mutates the avatar document in-place. Call avatar.save() after.
 *
 * Shared rate limit: 10 per hour. Only counts when BOTH succeed.
 * If one section fails, retries it once before giving up.
 * On total failure, keeps old texts and marks previewsStale = true.
 *
 * Round 3: the samples are about the workspace's own topic (`topic`, from
 * workspaceTopic), and each one is checked against `rules` (the session rules:
 * voice + avatar word lists, perspective) and repaired once when a never-use
 * word survived (M8). Words still there after that are stored in
 * previewBannedWords, so the page says so.
 *
 * N2 (round 3 trace): `topicSource` is workspaceTopic's source; 'none' means
 * the topic is the general fallback, which the page must not call "from this
 * workspace". It is stored with the samples (previewTopicSource).
 *
 * @param {object} avatar - avatar document (mutated)
 * @param {string} markdownContent - voice guide + avatar guide (sessionGuide)
 * @param {{ rules?: object|null, topic?: string, topicSource?: string }} [opts]
 * @returns {'success'|'failed'|'rate_limited'} generation status
 */
async function generateAvatarPreviews(avatar, markdownContent, { rules = null, topic = '', topicSource = '', voice = null } = {}) {
  // ── Rate limit check ──
  const now = new Date();
  const windowStart = avatar.previewRegenWindowStart;
  const windowExpired = !windowStart || (now - windowStart) >= PREVIEW_REGEN_WINDOW_MS;

  if (windowExpired) {
    avatar.previewRegenCount = 0;
    avatar.previewRegenWindowStart = now;
  }

  if (avatar.previewRegenCount >= PREVIEW_REGEN_LIMIT) {
    avatar.previewsStale = true;
    avatar.previewsGenerating = false; // the caller marked it; never leave the UI polling
    console.log(`[brand-voice] Preview regen rate-limited for avatar ${avatar._id} (${avatar.previewRegenCount}/${PREVIEW_REGEN_LIMIT})`);
    return 'rate_limited';
  }

  console.log(`[brand-voice] Generating previews for avatar ${avatar._id} (context: ${markdownContent.length} chars)`);

  // The workspace's own topic (round 3), not project management.
  const genericText = genericTextFor(topic);
  const compMessage = `Rewrite the following generic text in the voice and style above. Keep the same core message. Add no facts or claims.\n\n"${genericText}"`;
  const sampMessage = sampleRequestFor(topic);

  // Cost-ledger context shared by all preview generations in this run.
  const costCtx = {
    action: 'avatar_preview',
    workspaceId: avatar.workspace,
    metadata: { avatarId: avatar._id?.toString() },
  };

  const abortCtrl = new AbortController();
  const startTime = Date.now();
  const timeout = setTimeout(() => {
    console.error(`[brand-voice] Preview generation timed out after 180s`);
    abortCtrl.abort();
  }, 180_000);

  try {
    // ── Run sequentially to avoid competing for Writing Engine resources ──
    let compText = '';
    let sampText = '';

    try {
      compText = await generateOnePreview(markdownContent, compMessage, abortCtrl.signal, costCtx, rules);
    } catch (err) {
      console.error('[brand-voice] Comparison generation failed:', err.message);
    }

    try {
      sampText = await generateOnePreview(markdownContent, sampMessage, abortCtrl.signal, costCtx, rules);
    } catch (err) {
      console.error('[brand-voice] Sample generation failed:', err.message);
    }

    console.log(`[brand-voice] Both generations done in ${Date.now() - startTime}ms (comp: ${compText.length}, samp: ${sampText.length})`);

    // ── Retry: if one succeeded but the other failed, retry the failed one once ──
    if (compText && !sampText) {
      console.log('[brand-voice] Retrying sample generation...');
      try {
        sampText = await generateOnePreview(markdownContent, sampMessage, abortCtrl.signal, costCtx, rules);
      } catch (err) {
        console.error('[brand-voice] Sample retry failed:', err.message);
      }
    } else if (sampText && !compText) {
      console.log('[brand-voice] Retrying comparison generation...');
      try {
        compText = await generateOnePreview(markdownContent, compMessage, abortCtrl.signal, costCtx, rules);
      } catch (err) {
        console.error('[brand-voice] Comparison retry failed:', err.message);
      }
    }

    // ── Round 3 (M8): never-use words checked, one free repair each ──
    let stillBanned = [];
    if (rules && compText && sampText) {
      const comp = await checkAndRepair({ text: compText, guide: markdownContent, rules, signal: abortCtrl.signal, costCtx });
      const samp = await checkAndRepair({ text: sampText, guide: markdownContent, rules, signal: abortCtrl.signal, costCtx });
      compText = comp.text;
      sampText = samp.text;
      stillBanned = [...new Set([...comp.check.bannedFound, ...samp.check.bannedFound].map((b) => b.word))];
    }

    // ── Only count and update when BOTH succeed ──
    if (compText && sampText) {
      avatar.generatedComparison = compText;
      avatar.generatedSample = sampText;
      avatar.previewTopic = topic || '';
      avatar.previewTopicSource = topicSource || '';
      avatar.previewGenericText = genericText;
      avatar.previewBannedWords = stillBanned;
      // Tracer fix: the voice these samples follow (the page names it).
      avatar.previewVoiceId = voice && voice.id ? String(voice.id) : '';
      avatar.previewVoiceName = voice && voice.name ? String(voice.name) : '';
      avatar.previewRegenCount += 1;
      avatar.previewsStale = false;
      avatar.previewsGenerating = false;
      console.log(`[brand-voice] Preview generation succeeded (comp: ${compText.length} chars, samp: ${sampText.length} chars)`);
      return 'success';
    } else {
      // Keep old texts, mark stale
      avatar.previewsStale = true;
      avatar.previewsGenerating = false;
      console.error(`[brand-voice] Preview generation incomplete — comp: ${compText.length} chars, samp: ${sampText.length} chars`);
      return 'failed';
    }
  } catch (err) {
    console.error('[brand-voice] Preview generation failed:', err.message);
    avatar.previewsStale = true;
    avatar.previewsGenerating = false;
    return 'failed';
  } finally {
    clearTimeout(timeout);
  }
}

// What a sample run writes on the avatar (generateAvatarPreviews, and the
// guide hash a successful run was written from).
const SAMPLE_FIELDS = [
  'generatedComparison', 'generatedSample', 'previewTopic', 'previewTopicSource', 'previewGenericText',
  'previewBannedWords', 'previewRegenCount', 'previewRegenWindowStart', 'previewsStale', 'previewSourceHash',
  'previewVoiceId', 'previewVoiceName',
];

/**
 * Store what a background sample run produced (round 3 retrace). One plain
 * $set on the record by id and workspace, never doc.save(): save() adds a
 * __v filter when previewBannedWords changes (and on every avatar saved
 * before round 3, whose missing array default it writes), so an upload, a
 * Google Doc import or an upload delete during the 10 to 180 s run made it
 * throw a VersionError after the answer had gone. The samples were lost and
 * previewsGenerating stayed true, so the editor polled forever. Only the
 * fields the run changed are written (as save() did), previewsGenerating is
 * always cleared, and a failed write still clears it (the samples are then
 * marked out of date). Never throws.
 */
async function storeSampleRun(avatar, workspaceId) {
  const changed = typeof avatar.isModified === 'function'
    ? SAMPLE_FIELDS.filter((key) => avatar.isModified(key))
    : SAMPLE_FIELDS.filter((key) => avatar[key] !== undefined);
  const set = { previewsGenerating: false };
  for (const key of changed) set[key] = avatar[key];
  try {
    await Avatar.updateOne({ _id: avatar._id, workspace: workspaceId }, { $set: set });
  } catch (err) {
    console.error(`[brand-voice] could not store the samples of avatar ${avatar._id}:`, err.message);
    try {
      await Avatar.updateOne({ _id: avatar._id, workspace: workspaceId }, { $set: { previewsGenerating: false, previewsStale: true } });
    } catch (err2) {
      console.error(`[brand-voice] could not clear previewsGenerating of avatar ${avatar._id}:`, err2.message);
    }
  }
}

/**
 * The background half of an avatar save or create: write the samples, then
 * store them (storeSampleRun). Runs after the answer went out; never throws.
 */
async function writeSamplesInBackground(avatar, plan, workspaceId) {
  try {
    const { topic, source: topicSource } = await workspaceTopic(workspaceId, { avatar });
    const result = await generateAvatarPreviews(avatar, plan.context, { rules: plan.rules, topic, topicSource, voice: plan.voice });
    if (result === 'success') avatar.previewSourceHash = plan.contextHash;
  } catch (err) {
    console.error(`[brand-voice] sample generation failed for avatar ${avatar._id}:`, err.message);
    avatar.previewsGenerating = false;
    avatar.previewsStale = true;
  }
  await storeSampleRun(avatar, workspaceId);
}

/* ── Default settings (matches frontend BRAND_VOICE_DEFAULT) ─────────── */

// Defined next to the dormant-Default rule, which compares a voice with them.
const { DEFAULT_SETTINGS } = activeBrandVoice;

/* ── Plan limits for voices and avatars (D6, contract C4) ─────────────── */

/**
 * The plan limit and current use for voices (maxBrandVoices) or avatars
 * (maxAvatars) in this workspace. limit null = unlimited (or no org, which
 * the create checks have never limited). Locked items don't use a slot.
 */
async function workspaceAllowance(workspace, Model, limitKey) {
  const used = await Model.countDocuments({ workspace: workspace._id, locked: { $ne: true } });
  let tier = null;
  let config = null;
  if (workspace.organizationId) {
    ({ tier, config } = await tierService.getOrgTierConfig(workspace.organizationId));
  }
  const limit = config?.[limitKey] != null ? config[limitKey] : null;
  return { limit, used, tier, config };
}

/**
 * Round 3 trace (D13): the plan-limit check counts, then creates, so two
 * creates at limit - 1 both passed and the workspace went over its limit.
 * After a create, the records past the limit (by id: the newest last) are
 * this request's to undo: `doc` is removed when it is one of them, and the
 * caller answers 403 as if the check had refused it. Two racing requests
 * order the records the same way, so exactly the extra ones go.
 * @returns {Promise<boolean>} true when `doc` is within the limit (kept)
 */
async function keptWithinLimit(Model, workspaceId, doc, limit) {
  if (limit == null || !doc) return true;
  const rows = await Model.find({ workspace: workspaceId, locked: { $ne: true } }).select('_id').lean();
  const ids = (rows || []).map((r) => String(r._id)).sort();
  const rank = ids.indexOf(String(doc._id));
  if (rank === -1 || rank < limit) return true;
  await Model.deleteOne({ _id: doc._id, workspace: workspaceId });
  return false;
}

/**
 * Creating past the plan limit: 403, not 429 (429 means "slow down"; this is
 * a plan limit). `error` is the key the page reads today and `message` the
 * shared contract's key; both hold the same sentence.
 */
function sendQuotaExceeded(res, { limit, used, tier, config }, limitKey, noun) {
  const plan = config?.displayName ? `${config.displayName} plan` : 'plan';
  const message = `Your ${plan} allows ${limit} ${noun}${limit === 1 ? '' : 's'} per workspace. Upgrade your plan to add more.`;
  return res.status(403).json({
    error: message,
    message,
    code: 'QUOTA_EXCEEDED',
    quota: { limit, used, tier, limitKey, upgradeHint: tierService._upgradeHint(tier, limitKey) },
  });
}

/* ── Two open copies (round 3): optimistic concurrency ────────────────── */

/**
 * Compare the revision a page loaded (`base`) with the stored one. The
 * revision counts saves of the form's fields only (updatedAt also moves on a
 * toggle, a sample write or an upload, which would raise false alarms).
 * 'none' = not sent (older client: not checked), 'invalid' = not a whole
 * number, 'changed' = someone saved since, 'same'.
 */
function revisionConflict(base, storedRevision) {
  if (base === undefined || base === null) return 'none';
  if (typeof base !== 'number' || !Number.isInteger(base) || base < 0) return 'invalid';
  return (storedRevision || 0) === base ? 'same' : 'changed';
}

/** A filter that matches the stored revision `rev` (a record from before revisions has none). */
function revisionFilter(rev) {
  return rev ? { revision: rev } : { revision: { $in: [null, 0] } };
}

function sendVoiceChanged(res, current) {
  return res.status(409).json({
    error: 'This voice was changed in another tab or by someone else since you opened it.',
    code: 'VOICE_CHANGED',
    brandVoice: current,
  });
}

const AVATAR_CHANGED_MESSAGE = 'This writer was changed in another tab or by someone else since you opened it.';

function sendAvatarChanged(res, current) {
  return res.status(409).json({
    error: AVATAR_CHANGED_MESSAGE,
    code: 'AVATAR_CHANGED',
    avatar: current,
  });
}

/* ── 1. GET Brand Voice (active one) ──────────────────────────────────── */

/**
 * The voice the single-voice routes (GET and PUT /brand-voice) work on: the
 * custom voice in use, else any voice (all off, or locked), lean. A dormant
 * Default is not in use (findActiveCustomVoice switches it off) and always
 * reads as off. Never a pro voice: these routes edit a record. The voice that
 * stands in for a paused pro voice is in use.
 */
async function findPageVoice(workspaceId) {
  const inUse = (await findActiveCustomVoice(workspaceId)) || (await findStandIn(workspaceId));
  if (inUse) return inUse;
  const voice = await BrandVoice.findOne({ workspace: workspaceId }).lean();
  return voice && isDormantDefault(voice) ? { ...voice, active: false } : voice;
}

/**
 * A stored voice as the list shows it: on, too, while it stands in for a
 * paused pro voice. A failed read must not turn a finished save into an error.
 */
async function asListed(voice) {
  if (voice.active) return voice;
  const standIn = await findStandIn(voice.workspace).catch(() => null);
  return standIn && String(standIn._id) === String(voice._id) ? { ...voice, active: true } : voice;
}

/**
 * UX pass (integration): concurrent first visits (two tabs, the page's two
 * reads, or React's dev double effect) each saw no voice and each created a
 * "Default", so the list showed two. One create per workspace at a time; a
 * caller that waited gets the voice the first one made.
 */
const defaultVoiceInFlight = new Map();
function ensureDefaultVoice(workspaceId, create) {
  const key = String(workspaceId);
  if (defaultVoiceInFlight.has(key)) return defaultVoiceInFlight.get(key);
  const p = (async () => {
    const existing = await BrandVoice.findOne({ workspace: workspaceId }).lean();
    if (existing) return { voice: existing, created: false };
    const made = await create();
    return { voice: made.toObject(), created: true };
  })().finally(() => defaultVoiceInFlight.delete(key));
  defaultVoiceInFlight.set(key, p);
  return p;
}

const getBrandVoice = async (req, res) => {
  try {
    const workspace = req.workspace;

    // The voice in use, else any voice (all off, or locked), else a new one.
    let brandVoice = await findPageVoice(workspace._id);

    if (!brandVoice) {
      // First visit: create the default brand voice. It is off: a voice steers
      // the editor's AI only once someone saves it or turns it on.
      const settings = DEFAULT_SETTINGS;
      const content = generateBrandVoiceMarkdown(settings);
      const b2Key = `brand-voice/${workspace._id}/brand_voice.md`;

      const ensured = await ensureDefaultVoice(workspace._id, () => BrandVoice.create({
        workspace: workspace._id,
        createdBy: req.user.userId,
        name: 'Default',
        active: false,
        settings,
        content,
        b2Key,
        filename: 'brand_voice.md',
      }));
      brandVoice = ensured.voice;

      // Fire-and-forget B2 upload
      if (ensured.created) uploadBuffer(Buffer.from(content, 'utf-8'), 'text/markdown', b2Key).catch(() => {});
    }

    // While a pro voice is in use, no custom voice is.
    if (brandVoice.active && (await proVoice.findProVoiceInUse(workspace._id))) brandVoice = { ...brandVoice, active: false };

    res.json({ brandVoice });
  } catch (err) {
    console.error('getBrandVoice error:', err.message);
    res.status(500).json({ error: 'Failed to load this voice' });
  }
};

/* ── 2. PUT Brand Voice (update by ID or active) ─────────────────────── */

const saveBrandVoice = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { settings, name, imageStyle } = req.body;
    if (!settings) {
      return res.status(400).json({ error: 'settings is required' });
    }
    const settingsErr = validateBrandVoiceSettings(settings);
    if (settingsErr) {
      return res.status(400).json({ error: settingsErr });
    }
    // imageStyle: preset name or custom prompt; empty string clears it.
    // Validated here because this handler whitelists fields explicitly.
    let trimmedImageStyle;
    if (imageStyle !== undefined) {
      if (typeof imageStyle !== 'string') {
        return res.status(400).json({ error: 'imageStyle must be a string' });
      }
      trimmedImageStyle = imageStyle.trim();
      if (trimmedImageStyle.length > 2000) {
        return res.status(400).json({ error: 'imageStyle must be 2000 characters or less' });
      }
    }

    // A name that is sent is checked (D7): an empty or blank one is an error,
    // not silently ignored. No name sent keeps the saved one.
    let checkedName;
    if (name !== undefined) {
      const nameCheck = validateName(name);
      if (nameCheck.error) return res.status(400).json({ error: nameCheck.error });
      checkedName = nameCheck.value;
    }

    // Find target brand voice: by brandVoiceId param, or the one GET
    // /brand-voice shows (the voice in use, else any voice: a new workspace's
    // Default starts off, and its first save must still find it).
    const brandVoiceId = req.params.brandVoiceId;
    if (brandVoiceId && !mongoose.Types.ObjectId.isValid(brandVoiceId)) {
      return res.status(400).json({ error: 'Invalid voice id' });
    }

    let brandVoice = null;
    if (brandVoiceId) {
      brandVoice = await BrandVoice.findOne({ _id: brandVoiceId, workspace: workspace._id });
    } else {
      const pageVoice = await findPageVoice(workspace._id);
      if (pageVoice) brandVoice = await BrandVoice.findOne({ _id: pageVoice._id, workspace: workspace._id });
    }
    if (!brandVoice) {
      return res.status(404).json({ error: 'Voice not found' });
    }

    // Parity with the by-id route's rejectIfLocked(BrandVoice,'brandVoiceId')
    // middleware: the base active-voice PUT has no :brandVoiceId param, so that
    // middleware can't run and a locked-but-active voice was editable here but
    // not via /voices/:id. Enforce the same downgrade lock in-controller for the
    // base path (the by-id path is already guarded upstream). Mirrors the
    // guard's exact 403 contract so the FE sees one lock shape.
    if (!brandVoiceId && brandVoice.locked) {
      return res.status(403).json({
        error: 'This resource is locked. Upgrade your plan to unlock it.',
        code: 'RESOURCE_LOCKED',
        locked: true,
      });
    }

    // Round 3: two open copies overwrote each other with no warning (a stale
    // tab reverted a rename). The page sends the revision of the copy it
    // edited; when someone saved the voice since, the save is refused with
    // 409 VOICE_CHANGED and the stored copy, so the page can offer Reload or
    // Overwrite (Overwrite resends with the stored copy's revision). A save
    // without baseRevision (older clients) is not checked.
    const conflict = revisionConflict(req.body.baseRevision, brandVoice.revision);
    if (conflict === 'invalid') {
      return res.status(400).json({ error: 'baseRevision must be a whole number.' });
    }
    if (conflict === 'changed') {
      return sendVoiceChanged(res, await asListed(brandVoice.toObject()));
    }

    // D7: word lists split, trimmed and de-duplicated; conflicts rejected.
    // Merged over the saved settings, so a partial update keeps the rest.
    const normalized = normalizeVoiceSettings(settings, brandVoice.toObject().settings);
    if (normalized.error) {
      return res.status(400).json({ error: normalized.error });
    }

    const content = generateBrandVoiceMarkdown(normalized.settings);
    const updateFields = { settings: normalized.settings, content, filename: 'brand_voice.md' };
    if (checkedName !== undefined) updateFields.name = checkedName;
    if (trimmedImageStyle !== undefined) updateFields.imageStyle = trimmedImageStyle;

    // Upload brand_voice.md to B2. The .md is an archival copy — the engine
    // reads brandVoice.content from Mongo at session setup — so a failed or
    // unconfigured B2 must not fail the save (envs without B2 keys couldn't
    // save voices at all). Only record b2Key when the upload succeeded.
    const b2Key = `brand-voice/${workspace._id}/bv-${brandVoice._id}.md`;
    const t0 = Date.now();
    try {
      await uploadBuffer(Buffer.from(content, 'utf-8'), 'text/markdown', b2Key);
      console.log(`[saveBrandVoice] B2 upload took ${Date.now() - t0}ms`);
      updateFields.b2Key = b2Key;
    } catch (uploadErr) {
      console.error(`[saveBrandVoice] B2 upload failed (saving anyway): ${uploadErr.message}`);
    }

    // A save is a choice (chosenAt): the voice may now stand in when the voice
    // in use is deleted, and a writer avatar may fall back to it. UX pass
    // (2026-12-20, issue 4): a save NEVER changes the on/off state. The "Use in
    // editor" switch (toggleBrandVoice) is the only on/off control, so a voice
    // that is off stays off when saved, and one that is on stays on. So a later
    // save keeps the time of the choice: standInOf reads which voice was used
    // last from it. (A voice from before chosenAt was chosen when it was made.)
    if (!brandVoice.chosenAt) {
      updateFields.chosenAt = (wasChosen(brandVoice.toObject()) && brandVoice.createdAt) || new Date();
    }

    // Written only if the stored copy is still the one checked above: a save
    // from another tab that landed in between gets the same 409. Every save
    // moves the revision on.
    const loadedRevision = brandVoice.revision || 0;
    updateFields.revision = loadedRevision + 1;
    const saved = await BrandVoice.findOneAndUpdate(
      { _id: brandVoice._id, workspace: workspace._id, ...revisionFilter(loadedRevision) },
      { $set: updateFields },
      { new: true, runValidators: true },
    );
    if (!saved) {
      const current = await BrandVoice.findOne({ _id: brandVoice._id, workspace: workspace._id }).lean();
      if (!current) return res.status(404).json({ error: 'Voice not found' });
      return sendVoiceChanged(res, await asListed(current));
    }
    console.log(`[saveBrandVoice] DB save took ${Date.now() - t0}ms`);
    // The full saved voice (name, settings as stored after D7 tidying,
    // imageStyle, active, guide content, updatedAt): the form loads THIS after
    // a save, so a second Save can't resend the old values.
    res.json({ brandVoice: await asListed(saved.toObject()) });
  } catch (err) {
    if (err instanceof mongoose.Error.ValidationError) {
      return res.status(400).json({ error: err.message });
    }
    if (err instanceof mongoose.Error.CastError) {
      return res.status(400).json({ error: `Invalid ${err.path || 'id'} format` });
    }
    console.error('saveBrandVoice error:', err.message);
    res.status(500).json({ error: 'Failed to save this voice' });
  }
};

/* ── 3. POST Test Brand Voice ──────────────────────────────────────────── */

/**
 * Run a voice or avatar test once its system prompt is ready: take a test
 * slot, stream the text, and charge only when some text reached the browser.
 * A run that delivers nothing charges 0 and gives its slot back.
 *
 * The first SSE event is { type: 'quota', remaining, limit, used, resetAt,
 * cost }, read after the slot is taken, so the page's "tests remaining" is
 * exact while the test runs (useBrandVoice already reads `remaining` from any
 * event). cost is what this test charges if it delivers text.
 *
 * The run is settled before the stream ends: the page re-reads the count and
 * the credit balance as soon as the stream closes, and must see this run's
 * charge or its returned slot. A run that delivered nothing also sends a last
 * quota event with the slot given back.
 */
/*
 * Round 3 (M8, test box): after the text, the run checks it against `rules`
 * (voiceOutputCheck) and sends { type: 'voice_check', check, repaired,
 * repairFailed } so the page can show what the text does. When a never-use
 * word survived, it first sends { type: 'repairing', words }, repairs the text
 * once and sends { type: 'replace', text } with the fixed text. The repair is
 * free: the run is charged once, as before, and only when text was delivered.
 */
/**
 * Tracer fix: the avatar test takes a topic or an instruction ("Write a
 * 100-word intro… Give 3 tips.") as well as text to rewrite. Only text to
 * rewrite has client facts to keep; an instruction's numbers are not facts.
 */
const INSTRUCTION_RE = /^\s*(?:please\s+)?(?:write|give|create|draft|list|explain|describe|make|generate|compose|tell|summari[sz]e|outline|share|suggest|produce|craft|add|turn)\b/i;
// "Rewrite this as a LinkedIn post: <client text>": the client text is after the colon.
const REWRITE_THIS_RE = /^\s*(?:please\s+)?rewrite\s+(?:this|the\s+following|it)\b[^:\n]*:\s*([\s\S]+)$/i;
const ASKS_THE_AI_RE = /^\s*(?:please\s+)?(?:can|could|would|will)\s+you\b/i;

/**
 * Verifier fix: the client text in an avatar test's input, to fact-check, or
 * null when the input is a request to the AI (no facts of a client's):
 *  - "Rewrite this as …: <text>": the text after the colon;
 *  - a question to the AI ("Can you write …?", or one sentence ending "?");
 *  - an instruction (starts with an imperative: "Write …", "Give …");
 *  - a short topic line: one line, one sentence, under 15 words, with no
 *    closing full stop ("5 reasons to switch CRMs").
 * Anything else is text to rewrite.
 */
function clientTextOf(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  const rewrite = REWRITE_THIS_RE.exec(text);
  if (rewrite) return rewrite[1].trim() || null;
  if (ASKS_THE_AI_RE.test(text) || INSTRUCTION_RE.test(text)) return null;
  const oneLine = !/\n/.test(text);
  const words = text.split(/\s+/).filter(Boolean).length;
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean).length;
  if (oneLine && sentences === 1 && /\?["'”’)]*$/.test(text)) return null;
  if (oneLine && sentences === 1 && words < 15 && !/[.!]["'”’)]*$/.test(text)) return null;
  return text;
}

/** The input is a request to the AI, not client text (clientTextOf). */
function isInstruction(input) {
  return clientTextOf(input) === null;
}

async function runVoiceTest(req, res, { systemPrompt, input, metadata, rules = null, guide = '', lengthFromInput = true, factsInput = null }) {
  const reservation = await reserveTestSlot(req.user.userId);
  if (!reservation.ok) return sendTestLimitReached(res, reservation.usage);

  const { usage } = reservation;
  const cost = req.creditContext?.deductionEnabled ? (req.creditContext.estimatedCredits || 0) : 0;
  const quotaEvent = (u) => ({
    type: 'quota', remaining: u.remaining, limit: u.limit, used: u.used, resetAt: u.resetAt, cost,
  });
  let settled = false;
  const settle = async ({ delivered, text, send, signal, clientGone }) => {
    settled = true;
    if (!delivered) {
      await releaseTestSlot(reservation.logId);
      console.log('[brand-voice] test delivered no text: not charged, slot returned');
      return quotaEvent(await getTestUsage(req.user.userId));
    }
    // Charge the test preview AFTER text was delivered (review MAJOR: charging
    // before billed a Writing Engine failure). An engine that answers 200 and
    // then streams only an error delivered nothing, so it is not charged either.
    // deductForRequest finalizes (preDeduct + settle) so the 30-min orphan sweep
    // can't refund it; the gate already ran the pre-flight 402.
    await creditService.deductForRequest(req, metadata ? { metadata } : undefined);
    if (rules && !clientGone()) {
      try {
        const outcome = await checkAndRepair({
          text,
          guide,
          rules,
          // A rewrite keeps the input's length; a topic ("write about…") has none to keep.
          inputWords: lengthFromInput ? countWords(input) : undefined,
          // Round 4 (M5, M8): the client's facts the rewrite must keep, only
          // when the input is text to rewrite (tracer fix).
          input: factsInput || undefined,
          signal,
          costCtx: {
            action: 'voice_test',
            workspaceId: req.workspace?._id,
            organizationId: req.creditContext?.orgId,
            userId: req.user?.userId,
            metadata: { ...(metadata || {}) },
          },
          onRepairStart: (banned, lostFacts) => send({ type: 'repairing', words: banned.map((b) => b.word), facts: lostFacts || [] }),
        });
        if (outcome.repaired || outcome.tidied) send({ type: 'replace', text: outcome.text });
        send({ type: 'voice_check', check: outcome.check, repaired: outcome.repaired, repairFailed: outcome.repairFailed });
      } catch (err) {
        console.error('[brand-voice] voice check failed:', err.message);
      }
    }
    return null;
  };
  try {
    await streamRewriteResponse(req, res, systemPrompt, input, {
      firstEvent: quotaEvent(usage),
      beforeEnd: settle,
    });
  } catch (err) {
    // Refused before the stream started: nothing ran, the slot goes back.
    if (!settled) await releaseTestSlot(reservation.logId);
    throw err;
  }
}

const testBrandVoice = async (req, res) => {
  try {
    const workspace = req.workspace;

    const input = typeof req.body.input === 'string' ? req.body.input.trim() : '';
    if (!input) {
      return res.status(400).json({ error: 'Add some text to test.' });
    }
    if (countWords(input) > MAX_TEST_WORDS) {
      return res.status(400).json({ error: `Input must be ${MAX_TEST_WORDS} words or less` });
    }

    // C5: draft settings preview the unsaved form, checked like a save. With
    // no draft, the saved active voice is tested ({ input } alone).
    let guide;
    let rules;
    const draft = req.body.settings;
    if (draft !== undefined && draft !== null) {
      const draftName = req.body.name !== undefined ? req.body.name : draft?.name;
      if (draftName !== undefined) {
        const nameCheck = validateName(draftName);
        if (nameCheck.error) return res.status(400).json({ error: nameCheck.error });
      }
      const normalized = normalizeVoiceSettings(draft, DEFAULT_SETTINGS);
      if (normalized.error) return res.status(400).json({ error: normalized.error });
      guide = generateBrandVoiceMarkdown(normalized.settings);
      rules = rulesFromSettings(normalized.settings);
    } else {
      const brandVoice = await findActiveVoice(workspace._id);
      if (!brandVoice) {
        return res.status(400).json({ error: 'Save your voice settings first' });
      }
      const payload = sessionVoicePayload(brandVoice, null);
      guide = payload.content;
      rules = payload.rules;
    }

    // The voice test always rewrites the user's text: its facts must stay.
    await runVoiceTest(req, res, { systemPrompt: buildTestSystemPrompt(guide, 'rewrite', rules), input, rules, guide, factsInput: input });
  } catch (err) {
    if (!res.headersSent) {
      console.error('testBrandVoice error:', err.message);
      res.status(500).json({ error: 'Test failed. Please try again.' });
    }
  }
};

/* ── 3b. POST Draft voice settings from the client's content (7.3a) ───── */

/**
 * POST …/brand-voice/draft { url } or { text }. Reads a public page (SSRF
 * guarded) or pasted text, asks the model the voice test uses for voice
 * settings as JSON, checks and clamps every field, and returns them. Nothing
 * is saved: the page fills the form as unsaved changes for review.
 *
 * Price (decision, round 3): one draft is one small /rewrite call, the same
 * size as a voice test, so it is priced as one (the brandVoiceTest action,
 * 2 credits today) and counts as one test in the shared 10 per 4 hours. It is
 * charged only when usable settings come back.
 *
 * Round 3 trace (D9): the slot is taken BEFORE the page is fetched (only the
 * checks that need no network come first). Round 4 reverses D9's page rule:
 * a page that is refused (blocked, private, unknown, failed to load, too
 * little text) gives its slot back, and page fetches are limited to
 * DRAFT_FETCH_LIMIT per workspace per hour instead (429 DRAFT_FETCH_LIMIT).
 * A draft keeps its slot once the model ran, even when its answer is
 * unusable; it gives the slot back only when the engine failed or the client
 * left before the model call. A draft whose browser left (the page's request
 * was aborted, which the proxy passes on) stops its model call and is never
 * charged. The count is read before the charge, so a failed read can't follow
 * a charge.
 * Answers { settings, summary, detected, source: { kind, host, title, words }, quota }.
 * A refusal after the slot was taken also carries remaining, limit, used and
 * resetAt, so the page's count stays right.
 */
// Round 4 (minor table, row 1): a refused web page gives its test back, so
// page fetches for drafts have their own limit, or the endpoint would be a
// free fetcher: 20 per workspace per hour, in memory, per process.
const DRAFT_FETCH_LIMIT = 20;
const DRAFT_FETCH_WINDOW_MS = 60 * 60 * 1000;
const draftFetches = new Map(); // workspace id -> request times (ms)

function draftFetchTimes(workspaceKey, now = Date.now()) {
  const times = (draftFetches.get(workspaceKey) || []).filter((t) => now - t < DRAFT_FETCH_WINDOW_MS);
  if (times.length) draftFetches.set(workspaceKey, times);
  else draftFetches.delete(workspaceKey);
  return times;
}

/** The page fetches this workspace may still make this hour (0 = none). */
function draftFetchesLeft(workspaceKey) {
  return Math.max(0, DRAFT_FETCH_LIMIT - draftFetchTimes(workspaceKey).length);
}

/** Seconds until this workspace's oldest counted fetch leaves the window (at least 1). */
function draftFetchRetryAfter(workspaceKey) {
  const times = draftFetchTimes(workspaceKey);
  if (!times.length) return 1;
  const oldest = Math.min(...times);
  return Math.max(1, Math.ceil((oldest + DRAFT_FETCH_WINDOW_MS - Date.now()) / 1000));
}

/** Count one page fetch now; returns its time, for unnoteDraftFetch. */
function noteDraftFetch(workspaceKey) {
  const times = draftFetchTimes(workspaceKey);
  const at = Date.now();
  times.push(at);
  draftFetches.set(workspaceKey, times);
  return at;
}

/** Take back one counted fetch (no slot was reserved, so no fetch ran). */
function unnoteDraftFetch(workspaceKey, at) {
  const times = draftFetches.get(workspaceKey) || [];
  const i = times.indexOf(at);
  if (i >= 0) times.splice(i, 1);
  if (times.length) draftFetches.set(workspaceKey, times);
  else draftFetches.delete(workspaceKey);
}

const DRAFT_FETCH_LIMIT_MESSAGE = `You can draft from ${DRAFT_FETCH_LIMIT} web pages an hour in this workspace. Try again later, or paste the text instead.`;

const draftVoiceFromSource = async (req, res) => {
  let reservation = null;
  let keepSlot = false;
  let charged = false;
  const gone = new AbortController();
  onClientGone(req, res, () => gone.abort());
  const quotaOf = (u) => ({ remaining: u.remaining, limit: u.limit, used: u.used, resetAt: u.resetAt });
  const currentQuota = async () => {
    try {
      return quotaOf(await getTestUsage(req.user.userId));
    } catch {
      return reservation?.usage ? quotaOf(reservation.usage) : {};
    }
  };
  try {
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const pasted = typeof req.body?.text === 'string' ? req.body.text : '';
    if (!url && !pasted.trim()) {
      return res.status(400).json({ error: 'Paste a web address or some of the client\'s text.' });
    }

    // Checks that need no network take no slot.
    let pastedText = '';
    try {
      if (url) draftSource.checkUrl(url);
      else pastedText = draftSource.readPastedText(pasted);
    } catch (err) {
      if (err instanceof draftSource.DraftSourceError) return res.status(400).json({ error: err.message });
      throw err;
    }

    // Round 4: page fetches for drafts are held to DRAFT_FETCH_LIMIT per
    // workspace per hour (a refused page gives its test back, so this keeps
    // the endpoint from being a free fetcher). Tracer fix: checked BEFORE a
    // test slot is taken, and Retry-After is the real time left.
    const workspaceKey = String(req.workspace?._id || '');
    let countedAt = null;
    if (url) {
      if (draftFetchesLeft(workspaceKey) === 0) {
        res.set('Retry-After', String(draftFetchRetryAfter(workspaceKey)));
        return res.status(429).json({ error: DRAFT_FETCH_LIMIT_MESSAGE, code: 'DRAFT_FETCH_LIMIT', ...(await currentQuota()) });
      }
      // Verifier fix: counted here, before any await, so parallel drafts
      // can't all pass the check. Taken back below if no slot is reserved.
      countedAt = noteDraftFetch(workspaceKey);
    }

    reservation = await reserveTestSlot(req.user.userId);
    if (!reservation.ok) {
      if (countedAt !== null) unnoteDraftFetch(workspaceKey, countedAt);
      return sendTestLimitReached(res, reservation.usage);
    }

    let source;
    if (url) {
      // Round 4: a page that is refused never uses a test. One refused before
      // any request (a blocked, private or unknown address) and one fetched
      // with too little text both give the slot back. Tracer fix: every
      // attempt counts toward the page limit, DNS-refused ones too (the DNS
      // lookup alone could probe internal host names). Counted above.
      try {
        const page = await draftSource.fetchReadableText(url, { signal: gone.signal });
        source = { kind: 'url', host: page.host, title: page.title, text: page.text };
      } catch (err) {
        if (!(err instanceof draftSource.DraftSourceError)) throw err;
        await releaseTestSlot(reservation.logId);
        if (gone.signal.aborted) return;
        return res.status(400).json({ error: err.message, ...(await currentQuota()) });
      }
    } else {
      source = { kind: 'text', host: '', title: '', text: pastedText };
    }

    let answer = '';
    if (!gone.signal.aborted) {
      let engineFailed = false;
      try {
        answer = await rewriteOnce(draftSource.buildDraftPrompt(), source.text, AbortSignal.any([AbortSignal.timeout(60_000), gone.signal]), {
          action: 'voice_extraction',
          workspaceId: req.workspace?._id,
          organizationId: req.creditContext?.orgId,
          userId: req.user?.userId,
          metadata: { source: source.kind },
        });
      } catch (err) {
        if (!gone.signal.aborted) {
          engineFailed = true;
          console.error('[brand-voice] draft from source failed:', err.message);
        }
      }
      // Round 3 retrace (D9): once the model ran, the attempt counts against
      // the window for pasted text too, as it does for a page. An answer that
      // gives no usable settings gave the slot back, so text that tells the
      // model to answer in prose made unlimited free model calls. The slot
      // goes back only when the engine failed (it threw or answered non-OK)
      // or the client left before the call. A client that leaves while the
      // model runs keeps the slot: the call was made. Nothing is charged
      // unless usable settings come back.
      if (!engineFailed) keepSlot = true;
    }
    if (gone.signal.aborted) {
      if (!keepSlot) await releaseTestSlot(reservation.logId);
      console.log('[brand-voice] draft: the client left, nothing charged');
      return;
    }
    const parsed = draftSource.parseDraftSettings(answer, source.text, { ...DEFAULT_SETTINGS, avoidWords: [] });
    // The same D7 rules as a save (word lists, perspective words).
    const normalized = parsed ? normalizeVoiceSettings(parsed.settings, DEFAULT_SETTINGS) : null;
    if (!parsed || !normalized || normalized.error) {
      if (!keepSlot) await releaseTestSlot(reservation.logId);
      // 503, not 502/504: those are the edge's (noEdgeReservedStatus).
      const what = source.kind === 'url' ? 'this page' : 'this text';
      const message = keepSlot
        ? `Could not draft a voice from ${what}. Nothing was charged. It still counts as one test.`
        : `Could not draft a voice from ${what}. Nothing was charged. Please try again.`;
      return res.status(503).json({ error: message, message, code: 'DRAFT_FAILED', ...(await currentQuota()) });
    }

    // D9a: read the count first. A failed read throws here, before any charge.
    const usage = await getTestUsage(req.user.userId);
    if (gone.signal.aborted) {
      if (!keepSlot) await releaseTestSlot(reservation.logId);
      return;
    }
    await creditService.deductForRequest(req, { metadata: { source: source.kind, draft: true } });
    charged = true;
    res.json({
      settings: normalized.settings,
      summary: parsed.summary,
      // Round 4 (M10): what was measured in the sample. perspective null =
      // the sample mixes both or has too few pronouns: the page keeps its own.
      detected: parsed.detected,
      source: { kind: source.kind, host: source.host, title: source.title, words: countWords(source.text) },
      quota: quotaOf(usage),
    });
  } catch (err) {
    if (reservation?.ok && !charged && !keepSlot && !res.headersSent) await releaseTestSlot(reservation.logId);
    console.error('draftVoiceFromSource error:', err.message);
    if (!res.headersSent && !gone.signal.aborted) res.status(500).json({ error: 'Could not draft a voice. Please try again.' });
  }
};

/* ── 4. GET List Avatars ───────────────────────────────────────────────── */

const listAvatars = async (req, res) => {
  try {
    const workspace = req.workspace;

    const [avatars, allowance] = await Promise.all([
      Avatar.find({ workspace: workspace._id }).sort({ createdAt: -1 }).lean(),
      workspaceAllowance(workspace, Avatar, 'maxAvatars'),
    ]);
    // limit (null = unlimited) and used let the page disable "New Avatar".
    res.json({ avatars, limit: allowance.limit, used: allowance.used });
  } catch (err) {
    console.error('listAvatars error:', err.message);
    res.status(500).json({ error: 'Failed to load the writers' });
  }
};

/* ── 5. POST Create Avatar ─────────────────────────────────────────────── */

const createAvatar = async (req, res) => {
  try {
    const workspace = req.workspace;

    if (req.body.name === undefined) {
      return res.status(400).json({ error: "Name can't be empty." });
    }
    const inputErr = validateAvatarInput(req.body);
    if (inputErr) {
      return res.status(400).json({ error: inputErr });
    }

    // Check avatar count against tier limit (per workspace)
    const allowance = await workspaceAllowance(workspace, Avatar, 'maxAvatars');
    if (allowance.limit != null && allowance.used >= allowance.limit) {
      return sendQuotaExceeded(res, allowance, 'maxAvatars', 'writer');
    }

    // D7 (name, vocabulary). The avatar inherits the active voice's perspective.
    // Round 3: the voice also shapes the samples a create now writes.
    // Round 4: the voice the avatar writes under (switched on, else the
    // latest unlocked voice), as for its samples and test.
    const found = await avatarVoiceOf(workspace._id);
    const activeVoice = found ? found.voice : null;
    const fields = normalizeAvatarFields(req.body, enforcedVoice(found));
    if (fields.error) {
      return res.status(400).json({ error: fields.error });
    }

    // Plan tier at creation time (no org counts as free).
    const createdOnPlan = (allowance.tier || 'free') === 'free' ? 'free' : 'paid';

    // UX pass (issue 23): a new avatar starts with "Use in editor" OFF. The
    // page asks "Use <name> in the editor now?" after the first save; only a
    // create that says active: true (that answer) starts it on.
    const startOn = req.body.active === true;
    const avatarData = {
      workspace: workspace._id,
      createdBy: req.user.userId,
      ...fields.values,
      active: startOn,
      ...(startOn ? { activatedAt: new Date() } : {}),
      createdOnPlan,
    };

    // Generate avatar-only markdown
    avatarData.content = generateAvatarMarkdown(avatarData);

    const avatar = await Avatar.create(avatarData);
    // D13: two creates at limit - 1 can't both stay.
    if (!(await keptWithinLimit(Avatar, workspace._id, avatar, allowance.limit))) {
      return sendQuotaExceeded(res, { ...allowance, used: allowance.limit }, 'maxAvatars', 'writer');
    }

    // Upload avatar.md to B2 — best-effort. The avatar's markdown already lives
    // in Mongo (avatar.content), which is what the writing engine reads at run
    // time, so a failed/absent B2 upload (e.g. B2 unconfigured in local dev)
    // must NOT lose the just-created avatar. Persist the b2Key only on success.
    try {
      const b2Key = `brand-voice/${workspace._id}/avatars/${avatar._id}/avatar.md`;
      await uploadBuffer(Buffer.from(avatar.content, 'utf-8'), 'text/markdown', b2Key);
      avatar.b2Key = b2Key;
      await avatar.save();
    } catch (uploadErr) {
      console.warn('createAvatar: B2 markdown upload failed (avatar still created):', uploadErr.message);
    }

    // Round 3: "New Avatar" is a draft on the page until its first Save,
    // which creates the avatar with the whole persona. That save writes the
    // samples, as a later save does (free, in the background).
    const plan = planAvatarPreviews(avatar, activeVoice);
    if (plan.status === 'generating') {
      avatar.previewsGenerating = true;
      await avatar.save();
    }
    res.status(201).json({ avatar, previewStatus: plan.status, previewCost: 0 });

    if (plan.status !== 'generating') return;
    await writeSamplesInBackground(avatar, plan, workspace._id);
  } catch (err) {
    if (res.headersSent) {
      console.error('createAvatar error after the answer:', err.message);
      return;
    }
    if (handleMongooseError(res, err)) return;
    console.error('createAvatar error:', err.message);
    res.status(500).json({ error: 'Failed to create this writer' });
  }
};

/* ── 5b. GET Single Avatar (for polling preview generation status) ───── */

const getAvatar = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { avatarId } = req.params;
    if (!ensureValidObjectId(res, avatarId, 'writer id')) return;

    const avatar = await Avatar.findOne({ _id: avatarId, workspace: workspace._id });
    if (!avatar) {
      return res.status(404).json({ error: 'Writer not found' });
    }

    res.json({ avatar });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('getAvatar error:', err.message);
    res.status(500).json({ error: 'Failed to load this writer' });
  }
};

/* ── 6. PUT Update Avatar ──────────────────────────────────────────────── */

/**
 * What a save does about the automatic samples (D5). One of:
 *  - 'unchanged': the samples were written from this exact voice + avatar
 *    guide and are current, so nothing that shapes them changed. Skipped.
 *    (Icon, emoji or a no-op save land here.)
 *  - 'rate_limited': 10 regenerations an hour per avatar.
 *  - 'generating': runs in the background.
 *  - 'empty': the avatar has no persona content yet (name and icon only).
 *    Skipped.
 * Every sample set is free (Brand Voice QA decision, Dec 2026): the samples
 * are two short, rate-limited previews, and creditCosts avatarCreate is
 * inactive, so nothing here prices, pre-checks or charges credits. The paid AI
 * on this page is the explicit tests (brandVoiceTest, avatarTest).
 */

/** True when the avatar has any persona field the samples could follow. */
function hasPersonaContent(avatar) {
  const text = (v) => typeof v === 'string' && v.trim() !== '';
  const list = (v) => Array.isArray(v) && v.some(text);
  const tone = avatar.toneOverrides || {};
  const vocab = avatar.vocabulary || {};
  return text(avatar.role) || text(avatar.experience) || text(avatar.tagline)
    || text(avatar.writingQuirks) || text(avatar.openingStyle) || text(avatar.sample)
    || text(avatar.background) || list(avatar.traits)
    || list(vocab.uses) || list(vocab.avoids)
    || TONE_OVERRIDE_KEYS.some((k) => tone[k] != null)
    || (avatar.uploads || []).some(u => u && u.status === 'learned' && text(u.summary));
}
/**
 * `force` (round 3 trace, N1): the page's "Rewrite samples" asks for new
 * samples although nothing that shapes them changed (they still hold a
 * never-use word, or are out of date). It skips only the 'unchanged'
 * shortcut: an empty persona and the hourly limit still apply.
 */
function planAvatarPreviews(avatar, brandVoice, { force = false } = {}) {
  // Nothing to write samples from yet (a fresh "New Avatar" saved with only a
  // name or icon): no AI run on an empty persona. The samples follow once a
  // persona field is filled in.
  if (!hasPersonaContent(avatar)) return { status: 'empty' };

  const payload = sessionVoicePayload(brandVoice || null, avatar.toObject());
  const context = payload.content;
  const contextHash = crypto.createHash('sha256').update(context).digest('hex');
  const hasPreviews = !!(avatar.generatedSample || avatar.generatedComparison);

  // Round 3: samples from before the topic rule (no previewTopic) are about
  // project management, so the next save writes them again. UX pass (issue
  // 26): so are samples about another topic than the writer's own (the user's
  // topic, else its role or background), such as an old workspace article.
  const ownTopic = chosenAvatarTopic(avatar);
  const onTopic = !ownTopic || avatar.previewTopic === ownTopic.topic;
  if (!force && hasPreviews && !avatar.previewsStale && !avatar.previewsGenerating
    && avatar.previewSourceHash === contextHash && avatar.previewTopic && onTopic) {
    return { status: 'unchanged' };
  }

  const now = new Date();
  const windowStart = avatar.previewRegenWindowStart;
  const windowExpired = !windowStart || (now - windowStart) >= PREVIEW_REGEN_WINDOW_MS;
  const currentCount = windowExpired ? 0 : avatar.previewRegenCount;
  if (currentCount >= PREVIEW_REGEN_LIMIT) return { status: 'rate_limited' };

  return {
    status: 'generating',
    context,
    contextHash,
    rules: payload.rules,
    voice: brandVoice ? { id: String(brandVoice._id || ''), name: brandVoice.name || '' } : null,
  };
}

const updateAvatar = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { avatarId } = req.params;
    if (!ensureValidObjectId(res, avatarId, 'writer id')) return;

    const inputErr = validateAvatarInput(req.body);
    if (inputErr) {
      return res.status(400).json({ error: inputErr });
    }

    // Round 4: the voice the avatar writes under (switched on, else the latest
    // unlocked voice): its samples and its vocabulary check use it.
    const [avatar, found] = await Promise.all([
      Avatar.findOne({ _id: avatarId, workspace: workspace._id }),
      avatarVoiceOf(workspace._id),
    ]);
    const brandVoice = found ? found.voice : null;
    if (!avatar) {
      return res.status(404).json({ error: 'Writer not found' });
    }

    // Round 3: the two-tabs check (as for voices). A save that names the
    // revision it was edited from gets 409 AVATAR_CHANGED when someone saved
    // the avatar since. Without baseRevision (older clients) it is not checked.
    const conflict = revisionConflict(req.body.baseRevision, avatar.revision);
    if (conflict === 'invalid') {
      return res.status(400).json({ error: 'baseRevision must be a whole number.' });
    }
    if (conflict === 'changed') {
      return sendAvatarChanged(res, avatar.toObject());
    }

    // D7: name and vocabulary checked and tidied. The avatar inherits the
    // active voice's perspective, so its never-use list can't hold its words.
    const fields = normalizeAvatarFields(req.body, {
      ...enforcedVoice(found),
      current: avatar.toObject(),
    });
    if (fields.error) {
      return res.status(400).json({ error: fields.error });
    }
    const loadedRevision = avatar.revision || 0;
    for (const [key, value] of Object.entries(fields.values)) {
      avatar[key] = value;
    }
    avatar.revision = loadedRevision + 1;

    // Regenerate avatar-only markdown
    avatar.content = generateAvatarMarkdown(avatar.toObject());

    // Upload avatar.md to B2, best effort: the archival copy. Mongo's
    // avatar.content is what the engine and the samples read, so a failed or
    // unconfigured B2 must not fail the save (createAvatar does the same).
    const b2Key = `brand-voice/${workspace._id}/avatars/${avatar._id}/avatar.md`;
    const t0 = Date.now();
    let uploadedKey = '';
    try {
      await uploadBuffer(Buffer.from(avatar.content, 'utf-8'), 'text/markdown', b2Key);
      console.log(`[updateAvatar] B2 upload took ${Date.now() - t0}ms`);
      uploadedKey = b2Key;
    } catch (uploadErr) {
      console.warn('[updateAvatar] B2 markdown upload failed (saving anyway):', uploadErr.message);
    }

    // Decide about the samples before saving, so the answer can say it.
    // N1: { rewriteSamples: true } (the page's "Rewrite samples") writes them
    // again even when nothing that shapes them changed.
    // UX pass (issue 26): the page's "Write samples" sends the chosen topic
    // with rewriteSamples. Only then is previewTopic the user's pick (a plain
    // save may echo the automatic topic back, which must not pin it).
    if (req.body.rewriteSamples === true && typeof req.body.previewTopic === 'string') {
      const picked = req.body.previewTopic.replace(/\s+/g, ' ').trim();
      if ([...picked].length <= MAX_TOPIC_CHARS) avatar.previewTopicCustom = picked;
    }
    const plan = planAvatarPreviews(avatar, brandVoice, { force: req.body.rewriteSamples === true });
    if (plan.status === 'generating') {
      avatar.previewsGenerating = true;
    } else if (plan.status === 'empty') {
      // No persona: old samples (if any) no longer describe it; none are written.
      avatar.previewsGenerating = false;
      avatar.previewsStale = !!(avatar.generatedSample || avatar.generatedComparison);
    } else if (plan.status !== 'unchanged') {
      // Skipped while the persona changed: the samples are out of date.
      avatar.previewsGenerating = false;
      avatar.previewsStale = true;
    }

    // Round 3 trace (D5): the two-tabs check is part of the write, as in
    // saveBrandVoice. The fields are written only if the stored avatar still
    // has the revision read above, so of two saves from the same revision
    // the second gets 409 AVATAR_CHANGED (the check above alone let both
    // through while the upload ran).
    const update = {
      ...fields.values,
      revision: avatar.revision,
      content: avatar.content,
      previewsGenerating: !!avatar.previewsGenerating,
      previewsStale: !!avatar.previewsStale,
    };
    if (uploadedKey) update.b2Key = uploadedKey;
    // Issue 26 (D2): the picked topic must be stored, or the background write
    // (which reads the saved doc) falls back to the role topic.
    if (req.body.rewriteSamples === true && typeof avatar.previewTopicCustom === 'string') {
      update.previewTopicCustom = avatar.previewTopicCustom;
    }
    const saved = await Avatar.findOneAndUpdate(
      { _id: avatar._id, workspace: workspace._id, ...revisionFilter(loadedRevision) },
      { $set: update },
      { new: true, runValidators: true },
    );
    if (!saved) {
      const current = await Avatar.findOne({ _id: avatar._id, workspace: workspace._id }).lean();
      if (!current) return res.status(404).json({ error: 'Writer not found' });
      return sendAvatarChanged(res, current);
    }

    // Respond immediately; the samples are written in the background, free.
    // previewCost is always 0 (the samples are never charged); the key stays
    // for older clients that still read it.
    res.json({ avatar: saved, previewStatus: plan.status, previewCost: 0 });

    if (plan.status !== 'generating') return;
    await writeSamplesInBackground(saved, plan, workspace._id);
  } catch (err) {
    // D5: a save that lost a race to another write is a conflict, never a 500.
    if (!res.headersSent && err instanceof mongoose.Error.VersionError) {
      const current = await Avatar.findOne({ _id: req.params.avatarId, workspace: req.workspace?._id }).lean().catch(() => null);
      return current ? sendAvatarChanged(res, current) : res.status(409).json({ error: AVATAR_CHANGED_MESSAGE, code: 'AVATAR_CHANGED' });
    }
    if (!res.headersSent && handleMongooseError(res, err)) return;
    console.error('updateAvatar error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to save this writer' });
  }
};

/* ── 6b. PATCH Avatar sample topic (UX pass, issue 26) ─────────────────── */

/**
 * PATCH …/avatars/:avatarId/preview-topic (or …/avatars/:avatarId) with
 * { previewTopic } ('' or null = automatic: the writer's role or background,
 * then the workspace's topic). The user's topic wins for the samples. A new
 * topic writes the samples again by the usual rules: free, 10 an hour per
 * avatar ('rate_limited' marks them out of date), none for an empty persona.
 * It is not a persona edit, so the revision (two-tabs check) does not move.
 * Answers { avatar, previewStatus, previewCost: 0 }.
 */
const setAvatarPreviewTopic = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { avatarId } = req.params;
    if (!ensureValidObjectId(res, avatarId, 'writer id')) return;

    const body = req.body || {};
    const raw = body.previewTopic !== undefined ? body.previewTopic : body.topic;
    if (raw === undefined) {
      return res.status(400).json({ error: 'previewTopic is required.' });
    }
    if (raw !== null && typeof raw !== 'string') {
      return res.status(400).json({ error: 'previewTopic must be a string.' });
    }
    const topic = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
    if ([...topic].length > MAX_TOPIC_CHARS) {
      return res.status(400).json({ error: `Keep the topic to ${MAX_TOPIC_CHARS} characters or fewer.` });
    }

    const [avatar, found] = await Promise.all([
      Avatar.findOne({ _id: avatarId, workspace: workspace._id }),
      avatarVoiceOf(workspace._id),
    ]);
    if (!avatar) {
      return res.status(404).json({ error: 'Writer not found' });
    }

    const changed = (avatar.previewTopicCustom || '') !== topic;
    avatar.previewTopicCustom = topic;
    // Only a new topic (or an explicit rewrite) asks for samples.
    const plan = changed || body.rewriteSamples === true
      ? planAvatarPreviews(avatar, found ? found.voice : null, { force: true })
      : { status: 'unchanged' };

    const update = { previewTopicCustom: topic };
    if (plan.status === 'generating') update.previewsGenerating = true;
    else if (changed && plan.status === 'rate_limited') update.previewsStale = true;
    const saved = await Avatar.findOneAndUpdate(
      { _id: avatar._id, workspace: workspace._id },
      { $set: update },
      { new: true, runValidators: true },
    );
    if (!saved) {
      return res.status(404).json({ error: 'Writer not found' });
    }

    res.json({ avatar: saved, previewStatus: plan.status, previewCost: 0 });

    if (plan.status !== 'generating') return;
    await writeSamplesInBackground(saved, plan, workspace._id);
  } catch (err) {
    if (res.headersSent) {
      console.error('setAvatarPreviewTopic error after the answer:', err.message);
      return;
    }
    if (handleMongooseError(res, err)) return;
    console.error('setAvatarPreviewTopic error:', err.message);
    res.status(500).json({ error: 'Could not change the sample topic. Please try again.' });
  }
};

/* ── 7. DELETE Avatar ──────────────────────────────────────────────────── */

const deleteAvatar = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { avatarId } = req.params;
    if (!ensureValidObjectId(res, avatarId, 'writer id')) return;

    const avatar = await Avatar.findOneAndDelete({ _id: avatarId, workspace: workspace._id });
    if (!avatar) {
      return res.status(404).json({ error: 'Writer not found' });
    }

    // Clean up ALL B2 files under avatar prefix (fire-and-forget)
    // Covers avatar.md, avatar image, and all upload files + their versioned copies
    const avatarPrefix = `brand-voice/${workspace._id}/avatars/${avatarId}/`;
    deleteAllWithPrefix(avatarPrefix).then(n =>
      console.log(`[brand-voice] B2 cleanup: deleted ${n} versions under ${avatarPrefix}`)
    ).catch(err =>
      console.error(`[brand-voice] B2 cleanup failed for ${avatarPrefix}:`, err.message)
    );

    res.json({ message: 'Writer deleted' });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('deleteAvatar error:', err.message);
    res.status(500).json({ error: 'Failed to delete this writer' });
  }
};

/* ── 8. PATCH Toggle Avatar Active ─────────────────────────────────────── */

const toggleAvatar = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { avatarId } = req.params;
    if (!ensureValidObjectId(res, avatarId, 'writer id')) return;

    const avatar = await Avatar.findOne({ _id: avatarId, workspace: workspace._id });
    if (!avatar) {
      return res.status(404).json({ error: 'Writer not found' });
    }

    // Tracer fix: the switch sends the state it shows ({ active }), so a stale
    // tab can't flip a writer back (as the voice toggle). No body: flip, for
    // older clients.
    const wasOn = avatar.active === true;
    avatar.active = typeof req.body?.active === 'boolean' ? req.body.active : !avatar.active;
    // CE10 Major 8: the writer switched on last is the one new articles get.
    if (avatar.active && !wasOn) avatar.activatedAt = new Date();
    await avatar.save();
    res.json({ avatar });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('toggleAvatar error:', err.message);
    res.status(500).json({ error: 'Failed to switch this writer' });
  }
};

/* ── 9. POST Test Avatar Writing ───────────────────────────────────────── */

const testAvatar = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { avatarId } = req.params;
    if (!ensureValidObjectId(res, avatarId, 'writer id')) return;

    const input = typeof req.body.input === 'string' ? req.body.input.trim() : '';
    if (!input) {
      return res.status(400).json({ error: 'Add a topic or some text to test.' });
    }
    if (countWords(input) > MAX_TEST_WORDS) {
      return res.status(400).json({ error: `Input must be ${MAX_TEST_WORDS} words or less` });
    }

    // Round 4: the voice the avatar writes under, as for its samples: the
    // voice switched on, else the latest unlocked voice (a Free workspace
    // whose one voice is switched off still tests against it).
    const [avatar, found] = await Promise.all([
      Avatar.findOne({ _id: avatarId, workspace: workspace._id }).lean(),
      avatarVoiceOf(workspace._id),
    ]);
    const brandVoice = found ? found.voice : null;
    if (!avatar) {
      return res.status(404).json({ error: 'Writer not found' });
    }

    // C5: draft avatar fields preview the unsaved form, checked like a save
    // and laid over the saved avatar. With no draft, the saved avatar is tested.
    let subject = avatar;
    const draft = req.body.avatar;
    if (draft !== undefined && draft !== null) {
      if (typeof draft !== 'object' || Array.isArray(draft)) {
        return res.status(400).json({ error: 'avatar must be an object' });
      }
      const draftErr = validateAvatarInput(draft);
      if (draftErr) return res.status(400).json({ error: draftErr });
      const fields = normalizeAvatarFields(draft, {
        ...enforcedVoice(found),
        current: avatar,
      });
      if (fields.error) return res.status(400).json({ error: fields.error });
      subject = { ...avatar, ...fields.values };
    }

    // The active voice's guide, then this avatar's, as the editor gets them,
    // and their merged rules (round 3, M8: the avatar test ignored the voice's
    // never-use list; the output is now checked and repaired once).
    const payload = sessionVoicePayload(brandVoice || null, subject);
    await runVoiceTest(req, res, {
      systemPrompt: buildTestSystemPrompt(payload.content, 'write', payload.rules),
      input,
      metadata: { avatarId },
      rules: payload.rules,
      guide: payload.content,
      lengthFromInput: false,
      // Tracer fix: only text to rewrite has facts to keep, never an instruction.
      factsInput: clientTextOf(input),
    });
  } catch (err) {
    if (!res.headersSent && handleMongooseError(res, err)) return;
    if (!res.headersSent) {
      console.error('testAvatar error:', err.message);
      res.status(500).json({ error: 'Test failed. Please try again.' });
    }
  }
};

/* ── 10. POST Upload Avatar File ───────────────────────────────────────── */

const uploadAvatarFile = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { avatarId } = req.params;
    if (!ensureValidObjectId(res, avatarId, 'writer id')) return;

    const avatar = await Avatar.findOne({ _id: avatarId, workspace: workspace._id });
    if (!avatar) {
      return res.status(404).json({ error: 'Writer not found' });
    }

    if (avatar.uploads.length >= 5) {
      return res.status(400).json({ error: 'Maximum 5 uploads per writer' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'File is required' });
    }

    // Parse file content
    const { text, wordCount } = await parseFile(req.file.buffer, req.file.mimetype);
    if (wordCount < AVATAR_SAMPLE_MIN_WORDS) {
      return res.status(400).json({ error: tooFewWordsMessage('file', wordCount) });
    }

    // Upload original file to B2
    const hash = crypto.createHash('md5').update(req.file.buffer).digest('hex').slice(0, 8);
    const rawExt = (req.file.originalname.split('.').pop() || 'bin').toLowerCase();
    const ext = rawExt.replace(/[^a-z0-9]/g, '') || 'bin';
    const b2Key = `brand-voice/${workspace._id}/avatars/${avatarId}/documents/${Date.now()}-${hash}.${ext}`;
    await uploadBuffer(req.file.buffer, req.file.mimetype, b2Key);

    // Add upload record
    const uploadDoc = {
      originalName: req.file.originalname,
      b2Key,
      size: req.file.size,
      words: wordCount,
      status: 'learning',
    };
    avatar.uploads.push(uploadDoc);
    await avatar.save();

    const savedUpload = avatar.uploads[avatar.uploads.length - 1];

    // Fire-and-forget: summarize writing style via lightweight /api/rewrite
    (async () => {
      const t0 = Date.now();
      try {
        const systemPrompt = `You are a writing style analyst. Analyze the writing sample provided by the user and extract the author's writing style. Focus on:
1. Sentence structure patterns (short/long, simple/complex)
2. Vocabulary preferences and register
3. Tone and voice characteristics
4. Opening/closing patterns
5. Use of examples, analogies, or data
6. Paragraph length tendencies
7. Distinctive quirks or habits

Describe the style only. Do not repeat facts, names, products, numbers or claims from the sample: the summary is used to write about other topics.

Provide a concise style summary (max 200 words) that can be used to replicate this writing style. Only output the summary, nothing else.`;

        const response = await fetch(`${writingEngine.WRITING_ENGINE_URL}/api/rewrite`, {
          method: 'POST',
          headers: {
            ...writingEngine.engineHeaders(),
            ...(process.env.REWRITE_SECRET && { 'X-Rewrite-Secret': process.env.REWRITE_SECRET }),
          },
          body: JSON.stringify({
            systemPrompt,
            userMessage: text,
            maxTokens: 1000,
          }),
        });

        if (!response.ok) {
          throw new Error(`Rewrite API error (${response.status})`);
        }

        const fullText = await collectStreamText(response, {
          action: 'voice_extraction',
          workspaceId: workspace._id,
          userId: req.user?.userId,
          metadata: { avatarId, source: 'file_upload' },
        });
        console.log(`[brand-voice] summarization via /api/rewrite: ${Date.now() - t0}ms (${fullText.length} chars)`);

        // Update upload record
        await Avatar.findOneAndUpdate(
          { _id: avatarId, 'uploads._id': savedUpload._id },
          {
            $set: {
              'uploads.$.summary': fullText.trim(),
              'uploads.$.status': 'learned',
            },
          }
        );

        // Regenerate avatar-only markdown with new insights + upload to B2
        const updatedAvatar = await Avatar.findById(avatarId);
        if (updatedAvatar) {
          updatedAvatar.content = generateAvatarMarkdown(updatedAvatar.toObject());
          const mdKey = `brand-voice/${workspace._id}/avatars/${avatarId}/avatar.md`;
          await uploadBuffer(Buffer.from(updatedAvatar.content, 'utf-8'), 'text/markdown', mdKey);
          updatedAvatar.b2Key = mdKey;
          await updatedAvatar.save();
        }

        console.log(`[brand-voice] summarization complete for upload ${savedUpload._id} (${Date.now() - t0}ms total)`);
      } catch (err) {
        console.error(`[brand-voice] summarization failed for upload ${savedUpload._id}:`, err.message);
        // Mark upload as failed so UI doesn't show "Learning..." forever
        await Avatar.findOneAndUpdate(
          { _id: avatarId, 'uploads._id': savedUpload._id },
          { $set: { 'uploads.$.status': 'failed' } }
        ).catch(() => {});
      }
    })();

    res.status(201).json({ avatar });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('uploadAvatarFile error:', err.message);
    res.status(500).json({ error: 'Failed to upload file' });
  }
};

/* ── 11. DELETE Avatar Upload ──────────────────────────────────────────── */

const deleteAvatarUpload = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { avatarId, uploadId } = req.params;
    if (!ensureValidObjectId(res, avatarId, 'writer id')) return;
    if (!ensureValidObjectId(res, uploadId, 'upload id')) return;

    const avatar = await Avatar.findOne({ _id: avatarId, workspace: workspace._id });
    if (!avatar) {
      return res.status(404).json({ error: 'Writer not found' });
    }

    const upload = avatar.uploads.id(uploadId);
    if (!upload) {
      return res.status(404).json({ error: 'Upload not found' });
    }

    // Delete all versions from B2 (fire-and-forget)
    if (upload.b2Key) {
      deleteAllWithPrefix(upload.b2Key).catch(err =>
        console.error(`[brand-voice] B2 delete failed for ${upload.b2Key}:`, err.message)
      );
    }

    upload.deleteOne();

    // Regenerate avatar-only markdown + upload to B2 (best effort: the archival
    // copy; a failed upload must not keep the deleted upload in the guide).
    avatar.content = generateAvatarMarkdown(avatar.toObject());
    const mdKey = `brand-voice/${workspace._id}/avatars/${avatar._id}/avatar.md`;
    try {
      await uploadBuffer(Buffer.from(avatar.content, 'utf-8'), 'text/markdown', mdKey);
      avatar.b2Key = mdKey;
    } catch (uploadErr) {
      console.warn('[deleteAvatarUpload] B2 markdown upload failed (saving anyway):', uploadErr.message);
    }
    await avatar.save();

    res.json({ avatar });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('deleteAvatarUpload error:', err.message);
    res.status(500).json({ error: 'Failed to delete upload' });
  }
};

/* ── GET Rate Limit Status ─────────────────────────────────────────────── */

/**
 * The test allowance and what each AI action costs, for the page to show
 * before a run: { allowed, remaining, limit, used, windowHours, resetAt,
 * costs: { brandVoiceTest, avatarTest, avatarSamples } }. avatarSamples is
 * always 0: the automatic avatar samples are free. The key stays for older
 * clients.
 */
const getTestRateLimit = async (req, res) => {
  try {
    const [usage, costs, topic] = await Promise.all([
      getTestUsage(req.user.userId),
      resolveBrandVoiceCosts(req.workspace),
      workspaceTopic(req.workspace?._id),
    ]);
    // Round 3 (7.3b): the test box's default text is about the workspace's
    // own topic (source 'none' = the workspace has no articles or site yet).
    const sample = { topic: topic.topic, source: topic.source, text: genericTextFor(topic.topic) };
    res.json({ ...usage, costs, sample });
  } catch (err) {
    console.error('getTestRateLimit error:', err.message);
    res.status(500).json({ error: 'Failed to check rate limit' });
  }
};

/* ── 12. POST Upload Avatar Image ─────────────────────────────────── */

const uploadAvatarImage = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { avatarId } = req.params;
    if (!ensureValidObjectId(res, avatarId, 'writer id')) return;

    const avatar = await Avatar.findOne({ _id: avatarId, workspace: workspace._id });
    if (!avatar) {
      return res.status(404).json({ error: 'Writer not found' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'Image file is required' });
    }

    // Delete all versions of old image from B2 if exists
    if (avatar.avatarImage) {
      deleteAllWithPrefix(avatar.avatarImage).catch(err =>
        console.error(`[brand-voice] B2 delete old avatar image failed:`, err.message)
      );
    }

    // Upload to B2 under the avatar folder
    const imgExt = req.file.mimetype.split('/')[1] === 'jpeg' ? 'jpg' : req.file.mimetype.split('/')[1] || 'png';
    const imgHash = crypto.createHash('md5').update(req.file.buffer).digest('hex').slice(0, 8);
    const b2Key = `brand-voice/${workspace._id}/avatars/${avatarId}/image-${imgHash}.${imgExt}`;
    await uploadBuffer(req.file.buffer, req.file.mimetype, b2Key);
    avatar.avatarImage = b2Key;
    await avatar.save();

    res.json({ avatar });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('uploadAvatarImage error:', err.message);
    res.status(500).json({ error: 'Failed to upload the picture' });
  }
};

/* ── 13. DELETE Avatar Image ─────────────────────────────────────── */

const deleteAvatarImage = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { avatarId } = req.params;
    if (!ensureValidObjectId(res, avatarId, 'writer id')) return;

    const avatar = await Avatar.findOne({ _id: avatarId, workspace: workspace._id });
    if (!avatar) {
      return res.status(404).json({ error: 'Writer not found' });
    }

    if (avatar.avatarImage) {
      deleteAllWithPrefix(avatar.avatarImage).catch(err =>
        console.error(`[brand-voice] B2 delete avatar image failed:`, err.message)
      );
      avatar.avatarImage = '';
      await avatar.save();
    }

    res.json({ avatar });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('deleteAvatarImage error:', err.message);
    res.status(500).json({ error: 'Failed to delete the picture' });
  }
};

/* ── 14. POST Add an avatar writing sample: web page, Google Doc or text ─ */

const GOOGLE_DOC_REGEX = /docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]+)/;

// UX pass (issue 25): avatar samples go in as Brand Voice drafts do (a web
// page or pasted text) plus a Google Doc or a file, with ONE minimum for
// every kind: the Brand Voice draft's 60 words.
const AVATAR_SAMPLE_MIN_WORDS = draftSource.MIN_SOURCE_WORDS;
const AVATAR_SAMPLE_MAX_CHARS = 20_000;
const AVATAR_SAMPLE_NAME_MAX = 120;

function sampleWordCount(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

/** "This file has 42 words. Add at least 60 words." */
function tooFewWordsMessage(what, words) {
  return `This ${what} has ${words} ${words === 1 ? 'word' : 'words'}. Add at least ${AVATAR_SAMPLE_MIN_WORDS} words.`;
}

const SAMPLE_STYLE_PROMPT = `You are a writing style analyst. Analyze the writing sample provided by the user and extract the author's writing style. Focus on:
1. Sentence structure patterns (short/long, simple/complex)
2. Vocabulary preferences and register
3. Tone and voice characteristics
4. Opening/closing patterns
5. Use of examples, analogies, or data
6. Paragraph length tendencies
7. Distinctive quirks or habits

Describe the style only. Do not repeat facts, names, products, numbers or claims from the sample: the summary is used to write about other topics.

Provide a concise style summary (max 200 words) that can be used to replicate this writing style. Only output the summary, nothing else.`;

/**
 * Learns a sample's style in the background (free, as before): one small
 * /api/rewrite call, then the avatar's guide is written again. A failure
 * marks the sample failed so the page never shows "Learning" forever.
 */
async function learnAvatarSample({ avatarId, workspaceId, userId, uploadId, text, source }) {
  const t0 = Date.now();
  try {
    const response = await fetch(`${writingEngine.WRITING_ENGINE_URL}/api/rewrite`, {
      method: 'POST',
      headers: {
        ...writingEngine.engineHeaders(),
        ...(process.env.REWRITE_SECRET && { 'X-Rewrite-Secret': process.env.REWRITE_SECRET }),
      },
      body: JSON.stringify({ systemPrompt: SAMPLE_STYLE_PROMPT, userMessage: text, maxTokens: 1000 }),
    });
    if (!response.ok) throw new Error(`Rewrite API error (${response.status})`);
    const fullText = await collectStreamText(response, {
      action: 'voice_extraction',
      workspaceId,
      userId,
      metadata: { avatarId, source },
    });
    await Avatar.findOneAndUpdate(
      { _id: avatarId, 'uploads._id': uploadId },
      { $set: { 'uploads.$.summary': fullText.trim(), 'uploads.$.status': 'learned' } },
    );
    const updatedAvatar = await Avatar.findById(avatarId);
    if (updatedAvatar) {
      updatedAvatar.content = generateAvatarMarkdown(updatedAvatar.toObject());
      const mdKey = `brand-voice/${workspaceId}/avatars/${avatarId}/avatar.md`;
      try {
        await uploadBuffer(Buffer.from(updatedAvatar.content, 'utf-8'), 'text/markdown', mdKey);
        updatedAvatar.b2Key = mdKey;
      } catch (uploadErr) {
        console.warn(`[brand-voice] avatar.md upload failed (sample still learned): ${uploadErr.message}`);
      }
      await updatedAvatar.save();
    }
    console.log(`[brand-voice] ${source} sample learned for upload ${uploadId} (${Date.now() - t0}ms)`);
  } catch (err) {
    console.error(`[brand-voice] ${source} sample learning failed for upload ${uploadId}:`, err.message);
    await Avatar.findOneAndUpdate(
      { _id: avatarId, 'uploads._id': uploadId },
      { $set: { 'uploads.$.status': 'failed' } },
    ).catch(() => {});
  }
}

/** A public Google Doc's text, or { error } (a message the page shows). */
async function readGoogleDocText(url) {
  const match = url.match(GOOGLE_DOC_REGEX);
  if (!match) return { error: 'Invalid Google Docs URL. Use a link like https://docs.google.com/document/d/...' };
  const docId = match[1];
  // A fixed Google host built from the id: no user-chosen address is fetched.
  const exportUrl = `https://docs.google.com/document/d/${docId}/export?format=txt`;
  const noAccess = 'Cannot access this Google Doc. Make sure sharing is set to "Anyone with the link".';
  try {
    const fetchRes = await fetch(exportUrl, { signal: AbortSignal.timeout(20_000) });
    if (!fetchRes.ok) {
      if (fetchRes.status === 404) return { error: 'Google Doc not found. Make sure the document exists.' };
      if (fetchRes.status === 401 || fetchRes.status === 403) return { error: noAccess };
      return { error: `Failed to fetch Google Doc (HTTP ${fetchRes.status})` };
    }
    // A private doc answers with a redirect to Google's sign-in page, which
    // fetch follows to a 200 HTML page. That is not the document's text (a
    // text export is never HTML).
    let finalHost = '';
    try {
      finalHost = new URL(fetchRes.url || exportUrl).hostname;
    } catch { /* unknown host: rely on the content type */ }
    const contentType = fetchRes.headers.get('content-type') || '';
    if (finalHost === 'accounts.google.com' || contentType.includes('text/html')) return { error: noAccess };
    const text = (await fetchRes.text()).replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return { text, name: `Google Doc (${docId.slice(0, 8)}…)` };
  } catch {
    return { error: 'Failed to fetch Google Doc. Check your URL and try again.' };
  }
}

const AVATAR_PAGE_LIMIT_MESSAGE = `You can add ${DRAFT_FETCH_LIMIT} web pages an hour in this workspace. Try again later, or paste the text instead.`;

/**
 * POST …/avatars/:avatarId/import-url (and …/samples), body one of:
 *  - { url } a Google Docs link: its text export, as before;
 *  - { url } any other web page: read by the Brand Voice draft's reader
 *    (voiceDraftSource.fetchReadableText: the same SSRF guard, redirects
 *    re-checked, size and time caps) and held to the same page limit per
 *    workspace per hour (429 DRAFT_FETCH_LIMIT);
 *  - { text } pasted text.
 * Every kind needs AVATAR_SAMPLE_MIN_WORDS words. Answers 201 { avatar };
 * the style is learned in the background, free, as for a file.
 */
const importAvatarSample = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { avatarId } = req.params;
    if (!ensureValidObjectId(res, avatarId, 'writer id')) return;

    const avatar = await Avatar.findOne({ _id: avatarId, workspace: workspace._id });
    if (!avatar) {
      return res.status(404).json({ error: 'Writer not found' });
    }

    if (avatar.uploads.length >= 5) {
      return res.status(400).json({ error: 'Maximum 5 uploads per writer' });
    }

    // Every error below is in `error`, the field the page reads.
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const pasted = typeof req.body?.text === 'string' ? req.body.text : '';
    if (!url && !pasted.trim()) {
      return res.status(400).json({ error: 'Paste a web page link, a Google Docs link or some text.' });
    }

    let sample;
    if (!url) {
      const text = pasted.slice(0, AVATAR_SAMPLE_MAX_CHARS).replace(/\r\n/g, '\n').trim();
      const words = sampleWordCount(text);
      if (words < AVATAR_SAMPLE_MIN_WORDS) {
        return res.status(400).json({ error: tooFewWordsMessage('text', words) });
      }
      sample = { text, name: 'Pasted text', kind: 'text', sourceUrl: '', source: 'pasted_text' };
    } else if (GOOGLE_DOC_REGEX.test(url)) {
      const doc = await readGoogleDocText(url);
      if (doc.error) return res.status(400).json({ error: doc.error });
      const words = sampleWordCount(doc.text);
      if (words < AVATAR_SAMPLE_MIN_WORDS) {
        return res.status(400).json({ error: tooFewWordsMessage('document', words) });
      }
      sample = { text: doc.text, name: doc.name, kind: 'google_doc', sourceUrl: url, source: 'google_doc' };
    } else {
      // A web page: the address is checked before any network use.
      try {
        draftSource.checkUrl(url);
      } catch (err) {
        if (err instanceof draftSource.DraftSourceError) return res.status(400).json({ error: err.message });
        throw err;
      }
      const workspaceKey = String(workspace._id || '');
      if (draftFetchesLeft(workspaceKey) === 0) {
        res.set('Retry-After', String(draftFetchRetryAfter(workspaceKey)));
        return res.status(429).json({ error: AVATAR_PAGE_LIMIT_MESSAGE, code: 'DRAFT_FETCH_LIMIT' });
      }
      noteDraftFetch(workspaceKey);
      const gone = new AbortController();
      onClientGone(req, res, () => gone.abort());
      let page;
      try {
        page = await draftSource.fetchReadableText(url, { signal: gone.signal });
      } catch (err) {
        if (!(err instanceof draftSource.DraftSourceError)) throw err;
        if (gone.signal.aborted) return;
        return res.status(400).json({ error: err.message });
      }
      const name = [...String(page.title || page.host || 'Web page')].slice(0, AVATAR_SAMPLE_NAME_MAX).join('');
      sample = { text: page.text, name, kind: 'web_page', sourceUrl: url, source: 'web_page' };
    }

    // Archive the text in B2, best effort: the learned summary is what the
    // writer uses, so a failed or unconfigured B2 must not lose the sample.
    const buffer = Buffer.from(sample.text, 'utf-8');
    const hash = crypto.createHash('md5').update(buffer).digest('hex').slice(0, 8);
    let b2Key = `brand-voice/${workspace._id}/avatars/${avatarId}/documents/${Date.now()}-${hash}.txt`;
    try {
      await uploadBuffer(buffer, 'text/plain', b2Key);
    } catch (uploadErr) {
      console.warn(`[brand-voice] sample archive upload failed (sample still added): ${uploadErr.message}`);
      b2Key = '';
    }

    avatar.uploads.push({
      originalName: sample.name,
      b2Key,
      size: buffer.length,
      words: sampleWordCount(sample.text),
      status: 'learning',
      kind: sample.kind,
      sourceUrl: sample.sourceUrl,
    });
    await avatar.save();
    const savedUpload = avatar.uploads[avatar.uploads.length - 1];

    // Fire-and-forget: learn the style in the background.
    learnAvatarSample({
      avatarId,
      workspaceId: workspace._id,
      userId: req.user?.userId,
      uploadId: savedUpload._id,
      text: sample.text,
      source: sample.source,
    });

    res.status(201).json({ avatar });
  } catch (err) {
    if (res.headersSent) return;
    if (handleMongooseError(res, err)) return;
    console.error('importAvatarSample error:', err.message);
    res.status(500).json({ error: 'Could not add this sample. Please try again.' });
  }
};

/* ── Brand Voice CRUD (multiple voices per workspace) ─────────────────── */

/** The pro voice in use, as the voice list names it, or null. */
function proVoiceSummary(entry) {
  return entry ? { id: `${proVoice.PREFIX}${entry.slug}`, slug: entry.slug, name: entry.name, role: entry.role } : null;
}

const listBrandVoices = async (req, res) => {
  try {
    const workspace = req.workspace;
    const [voices, pro] = await Promise.all([
      BrandVoice.find({ workspace: workspace._id })
        .sort({ createdAt: 1 })
        .lean(),
      proVoice.workspaceProState(workspace._id),
    ]);
    const proInUse = proVoiceSummary(pro.inUse);

    // Auto-create default if none exist, so the page has a voice to show. It
    // is off: a voice steers the editor's AI only once someone saves it or
    // turns it on. Not for ?ensureDefault=false (Brand Voice QA: the Content
    // Editor's voice line only reads and creates nothing): a workspace with no
    // voice gets the empty list and "Voice: none".
    if (voices.length === 0 && req.query?.ensureDefault !== 'false') {
      // Determine plan tier for the auto-created default voice
      const orgId = workspace.organizationId;
      let autoCreatedOnPlan = 'free';
      if (orgId) {
        const { tier } = await tierService.getOrgTierConfig(orgId);
        autoCreatedOnPlan = tier === 'free' ? 'free' : 'paid';
      }

      const settings = DEFAULT_SETTINGS;
      const content = generateBrandVoiceMarkdown(settings);
      const b2Key = `brand-voice/${workspace._id}/brand_voice.md`;
      const ensured = await ensureDefaultVoice(workspace._id, () => BrandVoice.create({
        workspace: workspace._id,
        createdBy: req.user.userId,
        name: 'Default',
        active: false,
        settings,
        content,
        b2Key,
        filename: 'brand_voice.md',
        createdOnPlan: autoCreatedOnPlan,
      }));
      if (ensured.created) uploadBuffer(Buffer.from(content, 'utf-8'), 'text/markdown', b2Key).catch(() => {});
      const allowance = await workspaceAllowance(workspace, BrandVoice, 'maxBrandVoices');
      return res.json({ voices: [ensured.voice], proVoice: proInUse, limit: allowance.limit, used: allowance.used });
    }

    // An untouched "Default" that the page once created ON is not in use. It
    // is listed off, so the card and the editor's voice line show it off, and
    // it is switched off once.
    const dormant = voices.filter(isDormantDefault);
    if (dormant.length > 0) {
      await Promise.all(dormant.map((v) => switchOffDormantVoice(v)));
      for (const v of dormant) v.active = false;
    }
    // While a pro voice is in use (proVoice), no custom voice is.
    if (proInUse) for (const v of voices) v.active = false;
    // While one is paused (the plan ended), the voice that stands in for it is.
    const standIn = pro.paused ? standInOf(voices, pro.chosenAt) : null;
    if (standIn) standIn.active = true;

    // Tracer fix: `chosen` (activeBrandVoice.wasChosen) lets the page pick an
    // avatar's fallback voice as the server does (findAvatarVoice).
    for (const v of voices) v.chosen = wasChosen(v);
    // limit (null = unlimited) and used let the page disable "New Voice".
    const allowance = await workspaceAllowance(workspace, BrandVoice, 'maxBrandVoices');
    res.json({ voices, proVoice: proInUse, limit: allowance.limit, used: allowance.used });
  } catch (err) {
    console.error('listBrandVoices error:', err.message);
    res.status(500).json({ error: 'Failed to load the voices' });
  }
};

const createBrandVoice = async (req, res) => {
  try {
    const workspace = req.workspace;

    // D7: trimmed, 1 to 60 characters.
    const nameCheck = validateName(req.body.name === undefined ? '' : req.body.name);
    if (nameCheck.error) {
      return res.status(400).json({ error: nameCheck.error });
    }

    // Check brand voice count against tier limit (per workspace)
    const allowance = await workspaceAllowance(workspace, BrandVoice, 'maxBrandVoices');
    if (allowance.limit != null && allowance.used >= allowance.limit) {
      return sendQuotaExceeded(res, allowance, 'maxBrandVoices', 'custom voice');
    }

    // Plan tier at creation time (no org counts as free).
    const createdOnPlan = (allowance.tier || 'free') === 'free' ? 'free' : 'paid';

    const settings = DEFAULT_SETTINGS;
    const content = generateBrandVoiceMarkdown(settings);

    const brandVoice = await BrandVoice.create({
      workspace: workspace._id,
      createdBy: req.user.userId,
      name: nameCheck.value,
      active: false, // new voices start inactive
      settings,
      content,
      filename: 'brand_voice.md',
      createdOnPlan,
    });
    // D13: two creates at limit - 1 can't both stay.
    if (!(await keptWithinLimit(BrandVoice, workspace._id, brandVoice, allowance.limit))) {
      return sendQuotaExceeded(res, { ...allowance, used: allowance.limit }, 'maxBrandVoices', 'custom voice');
    }

    // Upload to B2, best effort: the voice already exists in Mongo, so a failed
    // upload must not answer 500 for a voice that was created (the retry would
    // then hit the plan limit). Record b2Key only when the upload succeeded.
    const b2Key = `brand-voice/${workspace._id}/bv-${brandVoice._id}.md`;
    let uploaded = false;
    try {
      await uploadBuffer(Buffer.from(content, 'utf-8'), 'text/markdown', b2Key);
      uploaded = true;
    } catch (uploadErr) {
      console.warn('[createBrandVoice] B2 upload failed (voice still created):', uploadErr.message);
    }
    if (uploaded) {
      brandVoice.b2Key = b2Key;
      await brandVoice.save();
    }

    res.status(201).json({ brandVoice });
  } catch (err) {
    console.error('createBrandVoice error:', err.message);
    res.status(500).json({ error: 'Failed to create this voice' });
  }
};

/** "Sales (copy)", or "Sales (copy 2)" when that name is taken; within 60 characters. */
function copyName(name, taken, suffixOf = (i) => (i === 1 ? ' (copy)' : ` (copy ${i})`)) {
  const base = String(name || 'Voice').replace(/\s+/g, ' ').trim();
  const keys = new Set(taken.map((n) => String(n).toLowerCase()));
  const nameWith = (suffix) => `${[...base].slice(0, NAME_MAX_CHARS - [...suffix].length).join('').trim()}${suffix}`;
  for (let i = 1; i < 100; i += 1) {
    const candidate = nameWith(suffixOf(i));
    if (!keys.has(candidate.toLowerCase())) return candidate;
  }
  return nameWith(suffixOf(1));
}

/** A pro voice's copy: "Ann Example copy", then "Ann Example copy 2". */
const proCopySuffix = (i) => (i === 1 ? ' copy' : ` copy ${i}`);

/**
 * Store a copy (of a custom or a pro voice) as a new custom voice: switched
 * off and unchosen, like a New Voice. Answers 403 QUOTA_EXCEEDED itself when
 * the workspace is at its plan limit, and returns null then.
 */
async function storeCopy(req, res, allowance, { name, settings, imageStyle = '' }) {
  const { workspace } = req;
  const content = generateBrandVoiceMarkdown(settings);
  const copy = await BrandVoice.create({
    workspace: workspace._id,
    createdBy: req.user.userId,
    name,
    active: false,
    settings,
    imageStyle,
    content,
    filename: 'brand_voice.md',
    createdOnPlan: (allowance.tier || 'free') === 'free' ? 'free' : 'paid',
  });
  // D13: a second copy made at the same moment can't take the workspace past its limit.
  if (!(await keptWithinLimit(BrandVoice, workspace._id, copy, allowance.limit))) {
    sendQuotaExceeded(res, { ...allowance, used: allowance.limit }, 'maxBrandVoices', 'custom voice');
    return null;
  }

  // B2 archival copy, best effort (as createBrandVoice).
  const b2Key = `brand-voice/${workspace._id}/bv-${copy._id}.md`;
  try {
    await uploadBuffer(Buffer.from(content, 'utf-8'), 'text/markdown', b2Key);
    copy.b2Key = b2Key;
    await copy.save();
  } catch (uploadErr) {
    console.warn('[copyBrandVoice] B2 upload failed (voice still created):', uploadErr.message);
  }
  return copy.toObject();
}

/**
 * POST …/voices/:id/duplicate (round 3, M7). A new voice with the same
 * settings and image style, named "<name> (copy)". It starts off and unchosen,
 * like a New Voice: it never takes over when the voice in use is deleted
 * until someone saves it or turns it on (D6). Over the plan limit it answers
 * 403 QUOTA_EXCEEDED with the limit, the same as a create.
 *
 * Round 3 trace (D7): an older voice can hold lists a save would refuse (a
 * word in both lists, or a never-use word its own perspective needs). The
 * copy got the default settings while the page said it was copied. It now
 * takes the settings the editor's AI uses for the source (sessionVoice's
 * cleaning, which leaves out only the clashing words) and the answer names
 * them: { brandVoice, leftOut }.
 */
const duplicateBrandVoice = async (req, res) => {
  try {
    const workspace = req.workspace;
    const { brandVoiceId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(brandVoiceId)) {
      return res.status(400).json({ error: 'Invalid voice id' });
    }
    const source = await BrandVoice.findOne({ _id: brandVoiceId, workspace: workspace._id }).lean();
    if (!source) {
      return res.status(404).json({ error: 'Voice not found' });
    }

    const allowance = await workspaceAllowance(workspace, BrandVoice, 'maxBrandVoices');
    if (allowance.limit != null && allowance.used >= allowance.limit) {
      return sendQuotaExceeded(res, allowance, 'maxBrandVoices', 'custom voice');
    }

    // The source's settings as the editor's AI reads them, then tidied the
    // way a save stores them (an old record may lack a field: the defaults
    // fill it).
    const { settings: cleaned, leftOut } = cleanVoiceSettings(source.settings || {});
    const normalized = normalizeVoiceSettings({}, cleaned);
    if (normalized.error) {
      return res.status(400).json({
        error: 'This voice can\'t be copied as it is. Open it, fix its word lists and save it. Then copy it.',
      });
    }
    const names = (await BrandVoice.find({ workspace: workspace._id }).select('name').lean()).map((v) => v.name);
    const copy = await storeCopy(req, res, allowance, {
      name: copyName(source.name, names),
      settings: normalized.settings,
      imageStyle: typeof source.imageStyle === 'string' ? source.imageStyle : '',
    });
    if (!copy) return;

    res.status(201).json({ brandVoice: copy, leftOut });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('duplicateBrandVoice error:', err.message);
    res.status(500).json({ error: 'Failed to duplicate this voice' });
  }
};

const deleteBrandVoice = async (req, res) => {
  try {
    const workspace = req.workspace;
    const { brandVoiceId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(brandVoiceId)) {
      return res.status(400).json({ error: 'Invalid voice id' });
    }

    const bv = await BrandVoice.findOne({ _id: brandVoiceId, workspace: workspace._id });
    if (!bv) {
      return res.status(404).json({ error: 'Voice not found' });
    }

    // Prevent deleting the last brand voice
    const count = await BrandVoice.countDocuments({ workspace: workspace._id });
    if (count <= 1) {
      return res.status(400).json({ error: 'You cannot delete your last voice' });
    }

    // A dormant Default (an untouched "Default" created on) was not in use,
    // and no custom voice is while a pro voice is.
    const wasActive = bv.active && !isDormantDefault(bv.toObject())
      && !(await proVoice.findProVoiceInUse(workspace._id));
    // Or it stood in for a paused pro voice (nothing is stored for that).
    const standIn = bv.active ? null : await findStandIn(workspace._id);
    const stoodIn = !!standIn && String(standIn._id) === String(bv._id);
    const stored = bv.toObject();
    await bv.deleteOne();

    // Round 3 trace (D13): two tabs deleting the last two voices both passed
    // the count above. A delete that leaves the workspace with no voice is
    // undone (the same record, same id, so articles that picked it keep it),
    // and refused as the last voice.
    if ((await BrandVoice.countDocuments({ workspace: workspace._id })) === 0) {
      await BrandVoice.collection.insertOne(stored);
      return res.status(400).json({ error: 'You cannot delete your last voice' });
    }

    // Clean up B2
    if (bv.b2Key) {
      deleteObject(bv.b2Key).catch(() => {});
    }

    // If the deleted voice was in use, the oldest remaining voice that someone
    // chose (saved or turned on, or customized before that was recorded) takes
    // over. An untouched voice is never put in use without a user action: with
    // none left, no voice is in use until someone turns one on. Round 3: nor
    // is a voice someone switched off.
    let takesOver = null;
    if (wasActive) {
      const remaining = await BrandVoice.find({ workspace: workspace._id, locked: { $ne: true } })
        .sort({ createdAt: 1 })
        .lean();
      const next = remaining.find((v) => wasChosen(v) && !v.switchedOffAt);
      if (next) {
        await BrandVoice.updateOne({ _id: next._id, workspace: workspace._id }, { $set: { active: true } });
        takesOver = { _id: String(next._id), name: next.name };
        // Round 3 trace (D13): a switch elsewhere may have turned another
        // voice on meanwhile. That choice wins: the take-over steps back and
        // the answer names the voice that is on.
        const others = await BrandVoice.find({ workspace: workspace._id, active: true, _id: { $ne: next._id } })
          .select('_id name active chosenAt settings imageStyle')
          .lean();
        const inUse = (others || []).find((v) => !isDormantDefault(v));
        // (The turn: someone may have switched this very voice on just now.)
        const stepBack = () => BrandVoice.updateOne(
          { _id: next._id, workspace: workspace._id, turn: next.turn ?? null }, { $set: { active: false } },
        );
        if (inUse) {
          await stepBack();
          takesOver = { _id: String(inUse._id), name: inUse.name };
        } else {
          // The same for a pro voice someone turned on meanwhile.
          const pro = await proVoice.findProVoiceInUse(workspace._id);
          if (pro) {
            await stepBack();
            takesOver = { _id: pro._id, name: pro.name };
          }
        }
      }
    }

    if (stoodIn) {
      const next = await findActiveVoice(workspace._id);
      if (next) takesOver = { _id: String(next._id), name: next.name };
    }

    // wasActive and activeVoice let the page say what happened: which voice
    // the editor's AI uses now (activeVoice), or none.
    res.json({ success: true, wasActive: wasActive || stoodIn, activeVoice: takesOver });
  } catch (err) {
    if (err instanceof mongoose.Error.CastError) {
      return res.status(400).json({ error: `Invalid ${err.path || 'id'} format` });
    }
    console.error('deleteBrandVoice error:', err.message);
    res.status(500).json({ error: 'Failed to delete this voice' });
  }
};

/**
 * PATCH …/voices/:id/toggle with { active: true | false } (round 3, M7: a
 * voice could only be turned on). No body, or no boolean, means on (older
 * callers). On: this voice goes into use and every other one goes off. Off:
 * only this voice goes off, so the editor's AI uses no voice until one is
 * turned on, and switchedOffAt keeps a later save from turning it on again.
 * Answers { brandVoice, activeVoiceId } (null when no voice is in use).
 * A custom voice that goes on ends the pro voice in use (services/proVoice).
 */
const toggleBrandVoice = async (req, res) => {
  try {
    const workspace = req.workspace;
    const { brandVoiceId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(brandVoiceId)) {
      return res.status(400).json({ error: 'Invalid voice id' });
    }
    const wanted = req.body && req.body.active !== undefined ? req.body.active : true;
    if (typeof wanted !== 'boolean') {
      return res.status(400).json({ error: 'active must be true or false.' });
    }

    const bv = await BrandVoice.findOne({ _id: brandVoiceId, workspace: workspace._id });
    if (!bv) {
      return res.status(404).json({ error: 'Voice not found' });
    }

    if (!wanted) {
      bv.active = false;
      bv.markModified('active');
      bv.switchedOffAt = new Date();
      await bv.save();
      const inUse = await findActiveVoice(workspace._id);
      return res.json({ brandVoice: bv.toObject(), activeVoiceId: inUse ? String(inUse._id) : null });
    }

    // This voice on, every other one and the pro voice off. Two switches at
    // the same moment leave exactly one voice on (services/proVoice).
    const on = await proVoice.switchOnCustom(workspace._id, bv._id);
    if (!on) return res.status(404).json({ error: 'Voice not found' });
    // Read back: someone may have switched another voice on after this press.
    const inUse = await findActiveVoice(workspace._id);
    res.json({ brandVoice: on.toObject(), activeVoiceId: inUse ? String(inUse._id) : null });
  } catch (err) {
    if (err instanceof mongoose.Error.CastError) {
      return res.status(400).json({ error: `Invalid ${err.path || 'id'} format` });
    }
    console.error('toggleBrandVoice error:', err.message);
    res.status(500).json({ error: 'Failed to switch this voice' });
  }
};

/* ── Pro voices (Custom Voice, Dec 2026) ──────────────────────────────── */

function sendProVoicesLocked(res) {
  return res.status(403).json({ error: proVoice.LOCKED_MESSAGE, message: proVoice.LOCKED_MESSAGE, code: proVoice.LOCKED_CODE });
}

function sendProVoiceNotFound(res) {
  return res.status(404).json({ error: 'That pro voice does not exist.', code: 'PRO_VOICE_NOT_FOUND' });
}

/**
 * GET …/brand-voice/pro-voices: every pro voice (without its writing guide),
 * also for a Free workspace, which shows them locked. Answers { entitled,
 * inUse, paused, voices }: inUse is the slug of the one in use, paused the
 * slug of the one chosen before the plan ended (it does not apply now).
 */
const listProVoices = async (req, res) => {
  try {
    const state = await proVoice.workspaceProState(req.workspace._id);
    return res.json({
      entitled: state.entitled,
      inUse: state.inUse ? state.inUse.slug : null,
      paused: state.paused ? state.paused.slug : null,
      voices: proCatalogue.list().map(proCatalogue.publicView),
    });
  } catch (err) {
    console.error('listProVoices error:', err.message);
    return res.status(500).json({ error: 'Could not load the pro voices. Try again.' });
  }
};

/**
 * PATCH …/brand-voice/pro-voices/:slug/toggle with { active: true | false }
 * (no body means on, as for a custom voice). On: this voice goes into use and
 * every other one goes off. Off: only this one goes off. Free of credits, and
 * it never counts against the voice limit. Answers { inUse, activeVoiceId }:
 * the pro voice in use now, and the voice in use of any kind.
 */
const toggleProVoice = async (req, res) => {
  try {
    const { workspace } = req;
    const entry = proCatalogue.get(req.params.slug);
    if (!entry) return sendProVoiceNotFound(res);
    const wanted = req.body && req.body.active !== undefined ? req.body.active : true;
    if (typeof wanted !== 'boolean') {
      return res.status(400).json({ error: 'active must be true or false.' });
    }
    if (!(await proVoice.orgEntitled(workspace.organizationId))) return sendProVoicesLocked(res);

    if (wanted) await proVoice.switchOn(workspace._id, entry, req.user.userId);
    else await proVoice.switchOff(workspace._id, entry.slug);

    // Read back: someone may have switched another voice on at the same moment.
    const inUse = await findActiveVoice(workspace._id);
    return res.json({
      inUse: inUse && inUse.pro === true ? inUse.slug : null,
      activeVoiceId: inUse ? String(inUse._id) : null,
    });
  } catch (err) {
    console.error('toggleProVoice error:', err.message);
    return res.status(500).json({ error: 'Could not switch the voice. Try again.' });
  }
};

/**
 * POST …/brand-voice/pro-voices/:slug/copy: an editable custom voice with the
 * pro voice's settings and word lists, named "<Name> copy", switched off. It
 * counts against the plan's voice limit like any custom voice. The written
 * guide stays with the pro voice: a custom voice is what its form shows, and a
 * hidden guide would overrule what the user changes there.
 */
const copyProVoice = async (req, res) => {
  try {
    const { workspace } = req;
    const entry = proCatalogue.get(req.params.slug);
    if (!entry) return sendProVoiceNotFound(res);
    if (!(await proVoice.orgEntitled(workspace.organizationId))) return sendProVoicesLocked(res);

    const allowance = await workspaceAllowance(workspace, BrandVoice, 'maxBrandVoices');
    if (allowance.limit != null && allowance.used >= allowance.limit) {
      return sendQuotaExceeded(res, allowance, 'maxBrandVoices', 'custom voice');
    }
    // Checked like a save, so the copy can be opened and saved as it is.
    const { settings } = cleanVoiceSettings(entry.settings);
    const normalized = normalizeVoiceSettings({}, settings);
    if (normalized.error) throw new Error(`pro voice ${entry.slug} has settings a save refuses: ${normalized.error}`);

    const names = (await BrandVoice.find({ workspace: workspace._id }).select('name').lean()).map((v) => v.name);
    const copy = await storeCopy(req, res, allowance, {
      name: copyName(entry.name, names, proCopySuffix),
      settings: normalized.settings,
    });
    if (!copy) return;
    return res.status(201).json({ brandVoice: copy });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('copyProVoice error:', err.message);
    return res.status(500).json({ error: 'Could not copy this voice. Try again.' });
  }
};

module.exports = {
  listProVoices,
  toggleProVoice,
  copyProVoice,
  getBrandVoice,
  saveBrandVoice,
  testBrandVoice,
  draftVoiceFromSource,
  listBrandVoices,
  createBrandVoice,
  duplicateBrandVoice,
  deleteBrandVoice,
  toggleBrandVoice,
  listAvatars,
  getAvatar,
  createAvatar,
  updateAvatar,
  setAvatarPreviewTopic,
  deleteAvatar,
  toggleAvatar,
  testAvatar,
  uploadAvatarFile,
  deleteAvatarUpload,
  uploadAvatarImage,
  deleteAvatarImage,
  getTestRateLimit,
  importAvatarSample,
  // The old name (round 1 to 4 routes and tests): one handler now.
  importGoogleDoc: importAvatarSample,
  // Exported for test coverage (cost-ledger usage tap). Not part of the runtime API surface.
  collectStreamText,
  // Round 3: pure helpers, exported for tests only.
  _test: {
    revisionConflict, revisionFilter, copyName, buildTestSystemPrompt, buildPreviewSystemPrompt,
    humorRule, lengthRule, rulesFromSettings, checkAndRepair,
    // Round 3 trace.
    wordListRules, sharedVoiceRules, normalizeVoiceSettings, keptWithinLimit, planAvatarPreviews, generateAvatarPreviews,
    // Round 4.
    draftFetches, DRAFT_FETCH_LIMIT, buildFixPrompt, isInstruction, clientTextOf,
  },
};
