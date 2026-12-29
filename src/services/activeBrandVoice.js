'use strict';

/**
 * Brand Voice QA (Dec 2026): which brand voice the editor's AI uses.
 *
 * Decision: a voice steers the editor's AI only once someone has chosen it. A
 * user chooses a voice by saving it or by turning it on (BrandVoice.chosenAt).
 * Opening the Brand Voice page creates a "Default" voice so the page has one
 * to show. It is created off. UX pass (2026-12-20): a save never turns a voice
 * on or off; only the "Use in editor" switch does (brandVoiceController).
 *
 * Before this decision that Default was created ON, so many workspaces hold an
 * active Default nobody ever touched. Such a voice is dormant (isDormantDefault)
 * and is treated as off everywhere: every lookup of the voice in use goes
 * through findActiveVoice (a pro voice of the plan first, services/proVoice),
 * and the voice list reports it off. Either one switches it off once, lazily.
 * A voice a user turns on again has chosenAt set, so it is never switched off
 * again, and a customized voice is never touched by this rule.
 */

const BrandVoice = require('../models/BrandVoice');
const proVoice = require('./proVoice');

/* ── Default settings (matches frontend BRAND_VOICE_DEFAULT) ─────────── */

// What a new voice starts with: the page's auto-created Default and every New
// Voice. These values have not changed since voices were first auto-created,
// so an untouched Default from any date matches them.
const DEFAULT_SETTINGS = {
  formality: 35,
  warmth: 70,
  humor: 25,
  technicality: 40,
  perspective: 'you',
  sentenceStyle: 'mixed',
  formattingHabits: ['questions-as-headings', 'short-paragraphs', 'no-intro-filler'],
  useWords: [],
  avoidWords: [],
};

/** The name the page gives the voice it creates. */
const DEFAULT_VOICE_NAME = 'Default';

const SLIDER_KEYS = ['formality', 'warmth', 'humor', 'technicality'];

function isEmptyList(list) {
  return list === undefined || list === null || (Array.isArray(list) && list.length === 0);
}

/** The settings are exactly the defaults: the four sliders, perspective, sentence style, the same set of habits, no words. */
function hasDefaultSettings(settings) {
  if (!settings || typeof settings !== 'object') return false;
  if (SLIDER_KEYS.some((key) => settings[key] !== DEFAULT_SETTINGS[key])) return false;
  if (settings.perspective !== DEFAULT_SETTINGS.perspective) return false;
  if (settings.sentenceStyle !== DEFAULT_SETTINGS.sentenceStyle) return false;
  if (!Array.isArray(settings.formattingHabits)) return false;
  const habits = new Set(settings.formattingHabits);
  const defaults = new Set(DEFAULT_SETTINGS.formattingHabits);
  if (habits.size !== defaults.size || [...defaults].some((h) => !habits.has(h))) return false;
  return isEmptyList(settings.useWords) && isEmptyList(settings.avoidWords);
}

/** Nobody has shaped this voice: default settings and no image style, whatever its name. */
function isUntouched(voice) {
  const style = typeof voice.imageStyle === 'string' ? voice.imageStyle.trim() : '';
  return !style && hasDefaultSettings(voice.settings);
}

/**
 * Dormant: an ACTIVE voice nobody chose (chosenAt unset), named exactly
 * "Default", with no image style and the default settings. The page created
 * it on before the decision. It reads as off. Lean or hydrated voices.
 */
function isDormantDefault(voice) {
  return !!voice && typeof voice === 'object'
    && voice.active === true
    && !voice.chosenAt
    && voice.name === DEFAULT_VOICE_NAME
    && isUntouched(voice);
}

/**
 * chosenAt shipped with the Brand Voice QA fixes, merged to main on
 * 2026-12-06 05:11 UTC. A voice created before then may have been saved
 * without it. Since then a save or a switch always records it, and no path
 * created a customized voice without a choice until the round 3 Duplicate
 * (not live before 2026-12-08). The cutoff leaves room for the deploy.
 */
const CHOSEN_AT_SINCE = new Date('2026-12-07T00:00:00Z');

/** Created before chosenAt was recorded (a record without createdAt is old). */
function predatesChosenAt(voice) {
  const created = voice && voice.createdAt ? new Date(voice.createdAt).getTime() : NaN;
  return !Number.isFinite(created) || created < CHOSEN_AT_SINCE.getTime();
}

/**
 * Someone chose this voice (saved it or turned it on), or customized it
 * before chosenAt existed. Only such a voice is put in use without a user
 * action (deleting the voice in use passes the role on, and standInOf).
 *
 * Round 3 trace (D6): customized settings count only for a voice created
 * before chosenAt existed. A Duplicate copies customized settings, and a
 * copy nobody saved or turned on took over when the voice in use was
 * deleted. Newer voices need chosenAt. findActiveVoice and isDormantDefault
 * do not use this.
 */
function wasChosen(voice) {
  if (!voice || typeof voice !== 'object') return false;
  if (voice.chosenAt) return true;
  return predatesChosenAt(voice) && !isUntouched(voice);
}

/**
 * Switch a dormant voice off, once. The filter keeps the state of a voice that
 * was saved or turned on since it was read (both set chosenAt and move
 * updatedAt). updatedAt is not touched: this is not an edit. Best effort: a
 * failure is logged, and the voice is still treated as off.
 * @returns {Promise<boolean>} the voice was switched off by this call
 */
async function switchOffDormantVoice(voice) {
  if (!voice || !voice._id) return false;
  const filter = { _id: voice._id, active: true, chosenAt: null };
  if (voice.updatedAt) filter.updatedAt = voice.updatedAt;
  try {
    const res = await BrandVoice.updateOne(filter, { $set: { active: false } }, { timestamps: false });
    const switched = !!(res && res.modifiedCount);
    if (switched) console.log(`[brand-voice] untouched Default voice ${voice._id} switched off (workspace ${voice.workspace})`);
    return switched;
  } catch (err) {
    console.warn(`[brand-voice] could not switch off the untouched Default voice ${voice._id}: ${err.message}`);
    return false;
  }
}

/**
 * The workspace's voice in use (lean), or null. THE rule (Custom Voice, Dec
 * 2026): a pro voice that is chosen, known and covered by the plan is the voice
 * in use (services/proVoice; its _id is the string 'pro:<slug>'), else the
 * active custom voice, else the one that stands in for a pro voice the plan no
 * longer covers (standInOf). A failed read throws, so a caller can tell "no
 * voice" from "lookup failed".
 * @param {*} workspaceId  the workspace _id
 * @param {object} [opts]  as for findActiveCustomVoice
 */
async function findActiveVoice(workspaceId, opts = {}) {
  if (!workspaceId) return null;
  // Together: almost every workspace has no pro voice and needs the second.
  const [pro, custom] = await Promise.all([
    proVoice.findProVoiceInUse(workspaceId),
    findActiveCustomVoice(workspaceId, opts),
  ]);
  return pro || custom || findStandIn(workspaceId);
}

/**
 * The plan ended while a pro voice was chosen (SPEC V7). Switching the pro
 * voice on had turned every custom voice off, so the custom voice used last
 * stands in: the one with the highest turn, else the latest choice. As after a
 * delete, it is an unlocked voice someone chose and nobody switched off by
 * hand. A voice switched off since the pro voice was chosen was the stand-in:
 * the workspace then wants no voice, and no other one steps in. A voice first
 * saved since then was never in use: a save is no switch (UX pass, issue 4).
 *
 * Nothing is written, so paying again brings the pro voice back. Every reader
 * of the voice in use asks this one rule: findActiveVoice, the voice list and
 * the editor's voice menu.
 * @param {object[]} voices  the workspace's voices (lean), oldest first
 * @param {Date|null} proChosenAt  when the paused pro voice was chosen
 * @returns {object|null} one of `voices`
 */
function standInOf(voices, proChosenAt) {
  const time = (d) => (d ? new Date(d).getTime() : 0);
  const turn = (v) => (typeof v.turn === 'number' ? v.turn : -1);
  const before = (v) => turn(v) >= 0 || !proChosenAt || time(v.chosenAt) <= time(proChosenAt);
  if (voices.some((v) => v.active === true && !isDormantDefault(v))) return null;
  if (proChosenAt && voices.some((v) => time(v.switchedOffAt) > time(proChosenAt))) return null;
  const [last] = voices
    .filter((v) => v.locked !== true && !v.switchedOffAt && wasChosen(v) && before(v))
    .sort((a, b) => turn(b) - turn(a) || time(b.chosenAt) - time(a.chosenAt));
  return last || null;
}

/** The workspace's voice that stands in for its paused pro voice (lean, reads as on), or null. */
async function findStandIn(workspaceId) {
  const paused = await proVoice.findPausedChoice(workspaceId);
  if (!paused) return null;
  const voices = await BrandVoice.find({ workspace: workspaceId }).sort({ createdAt: 1 }).lean();
  const voice = standInOf(voices, paused.chosenAt);
  return voice ? { ...voice, active: true } : null;
}

/**
 * The workspace's active CUSTOM voice (lean BrandVoice record), or null, also
 * while a pro voice is in use. Only for code that edits the record; whoever
 * asks which voice writes needs findActiveVoice. A dormant Default is not in
 * use: it is switched off, and another active voice (older data can hold two)
 * is returned instead, if there is one.
 * @param {*} workspaceId  the workspace _id
 * @param {object} [opts]
 * @param {boolean} [opts.switchOff=true]  false only reads: a dormant Default still reads as off
 */
async function findActiveCustomVoice(workspaceId, { switchOff = true } = {}) {
  if (!workspaceId) return null;
  const voice = await BrandVoice.findOne({ workspace: workspaceId, active: true }).lean();
  if (!voice) return null;
  if (!isDormantDefault(voice)) return voice;
  if (switchOff) await switchOffDormantVoice(voice);
  const other = await BrandVoice.findOne({ workspace: workspaceId, active: true, _id: { $ne: voice._id } }).lean();
  return other && !isDormantDefault(other) ? other : null;
}

/**
 * Brand Voice round 4 (follow-up): the voice a writer avatar's samples, its
 * test and its vocabulary warnings use. The voice in use (switched on); when
 * none is on, the workspace's most recently updated voice that is not locked
 * (on Free, the only voice). The tester switched the one Free voice off and
 * on, and the avatar then had no voice at all. `switchedOff` says the voice
 * applies only to articles that pick it. null: the workspace has no voice.
 * A failed read throws, as findActiveVoice does.
 * @returns {Promise<{ voice: object, switchedOff: boolean }|null>}
 */
async function findAvatarVoice(workspaceId) {
  if (!workspaceId) return null;
  const inUse = await findActiveVoice(workspaceId);
  if (inUse) return { voice: inUse, switchedOff: false };
  // Tracer fix: only a voice someone chose (saved or switched on) is a
  // fallback. The auto-created, untouched "Default" is nobody's voice: it
  // must not shape a writer's samples or block its word lists.
  const unlocked = await BrandVoice.find({ workspace: workspaceId, locked: { $ne: true } })
    .sort({ updatedAt: -1 })
    .lean();
  const latest = (unlocked || []).find((v) => wasChosen(v) && !isDormantDefault(v));
  return latest ? { voice: latest, switchedOff: true } : null;
}

module.exports = {
  DEFAULT_SETTINGS,
  DEFAULT_VOICE_NAME,
  CHOSEN_AT_SINCE,
  hasDefaultSettings,
  isDormantDefault,
  wasChosen,
  switchOffDormantVoice,
  findActiveVoice,
  findActiveCustomVoice,
  standInOf,
  findStandIn,
  findAvatarVoice,
};
