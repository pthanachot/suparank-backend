'use strict';

/**
 * Brand Voice round 3 (UX 7.2): the voice and writer an ARTICLE's AI runs use.
 *
 * The agency report: "Agencies work client by client, so the voice should
 * belong to the article, not be one global setting you can't turn off." An
 * open editor could name one voice while the AI used another, and the writer
 * choice lived in one browser's localStorage. The choice is now stored on the
 * article (Content.voiceChoice) and every AI path reads it here:
 *
 *   voice   'workspace' (or unset)  the workspace's voice in use
 *                                   (activeBrandVoice.findActiveVoice)
 *           'none'                  no brand voice for this article
 *           <BrandVoice id>         that voice of the same workspace, on or
 *                                   off on the Brand Voice page. A voice that
 *                                   was deleted or locked by a downgrade falls
 *                                   back to the workspace's voice in use.
 *           'pro:<slug>'            that pro voice (services/proVoice). When
 *                                   the plan no longer covers it, or this
 *                                   version does not know it, the article
 *                                   falls back as for a deleted voice.
 *   writer  avatarChosen false      the run's own avatarId (the editor's
 *                                   chooser, as before this change)
 *           avatarChosen true       avatarId (null = no writer). Round 4: a
 *                                   writer switched off on the Brand Voice
 *                                   page is still used by an article that
 *                                   picked it (as voices); a new pick needs
 *                                   it on (PUT answers 409 AVATAR_OFF).
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const BrandVoice = require('../models/BrandVoice');
const Avatar = require('../models/Avatar');
const activeBrandVoice = require('./activeBrandVoice');
const proVoice = require('./proVoice');

const VOICE_WORKSPACE = 'workspace';
const VOICE_NONE = 'none';

const isId = (v) => typeof v === 'string' && mongoose.Types.ObjectId.isValid(v) && /^[a-f0-9]{24}$/i.test(v);

/** The article's stored choice, normalized: { voice, avatarId, avatarChosen }. */
function choiceOf(content) {
  const c = content && content.voiceChoice && typeof content.voiceChoice === 'object' ? content.voiceChoice : {};
  const raw = typeof c.voice === 'string' ? c.voice.trim() : '';
  const voice = raw === VOICE_NONE || isId(raw) || proVoice.isProId(raw) ? raw : VOICE_WORKSPACE;
  const avatarChosen = c.avatarChosen === true;
  const avatarId = avatarChosen && c.avatarId ? String(c.avatarId) : null;
  return { voice, avatarId, avatarChosen };
}

function workspaceOf(content) {
  return content ? (content.workspaceId || content.workspace) : null;
}

/**
 * The brand voice this article's runs use (lean) and where the choice came
 * from: { brandVoice, source }. source is 'article' when the article chose a
 * voice or no voice, 'workspace' otherwise. A failed read throws (a caller
 * that treats the voice as optional catches it, as loadSessionVoice did).
 * `missing`: the article's own choice does not apply (deleted, locked, or a
 * pro voice this plan does not cover) and the workspace's voice is used.
 */
async function resolveBrandVoice(content) {
  const workspaceId = workspaceOf(content);
  if (!workspaceId) return { brandVoice: null, source: VOICE_WORKSPACE };
  const choice = choiceOf(content);
  if (choice.voice === VOICE_NONE) return { brandVoice: null, source: 'article' };
  let missing = false;
  if (isId(choice.voice)) {
    const v = await BrandVoice.findOne({ _id: choice.voice, workspace: workspaceId, locked: { $ne: true } }).lean();
    if (v) return { brandVoice: v, source: 'article' };
    // Round 3 trace (7.2-D5): the chosen voice was deleted or locked. The
    // fallback is said, not silent: the editor names it under the chips.
    missing = true;
  } else if (proVoice.isProId(choice.voice)) {
    const { voice } = await proVoice.findChosenProVoice(workspaceId, choice.voice);
    if (voice) return { brandVoice: voice, source: 'article' };
    missing = true;
  }
  const v = await activeBrandVoice.findActiveVoice(workspaceId);
  // Round 2 trace: a chosen voice locked by a downgrade that is still the
  // workspace's voice in use is not missing: the article gets it anyway.
  if (missing && v && String(v._id) === choice.voice) missing = false;
  return missing
    ? { brandVoice: v || null, source: VOICE_WORKSPACE, missing: true }
    : { brandVoice: v || null, source: VOICE_WORKSPACE };
}

/**
 * The writer id a run on this article uses: the article's own writer once it
 * chose one (null = none), else the run's avatarId (undefined when the run
 * sent none).
 */
function effectiveAvatarId(content, runAvatarId) {
  const choice = choiceOf(content);
  return choice.avatarChosen ? choice.avatarId : runAvatarId;
}

/** A writer of this workspace that is switched on (lean), or null. */
async function findActiveAvatar(content, avatarId) {
  const workspaceId = workspaceOf(content);
  if (!workspaceId || !isId(typeof avatarId === 'string' ? avatarId : String(avatarId || ''))) return null;
  return Avatar.findOne({ _id: String(avatarId), workspace: workspaceId, active: true }).lean();
}

/**
 * Round 4 (on/off works like the voices'): the writer an ARTICLE picked
 * (lean), switched on or off, or null. "Switched off" means a writer is not
 * offered for new choices; an article that already picked it keeps it, as an
 * article that picked a switched-off voice keeps that voice. A writer locked
 * by a downgrade, or deleted, is not used. The same query as aiController's
 * loadSessionVoice for the article's writer: { _id, workspace, locked: { $ne: true } }.
 */
async function findChosenAvatar(content, avatarId) {
  const workspaceId = workspaceOf(content);
  if (!workspaceId || !isId(typeof avatarId === 'string' ? avatarId : String(avatarId || ''))) return null;
  return Avatar.findOne({ _id: String(avatarId), workspace: workspaceId, locked: { $ne: true } }).lean();
}

/**
 * CE10 Major 8: the writer a NEW article starts with. The tester switched
 * Maya Chen on ("Active avatar"), yet every new article opened with
 * "Writer: None": a new article had no voiceChoice, so no writer resolved and
 * the editor sent none. The default is the writer switched on most recently
 * (activatedAt, else when it was made: older writers started switched on;
 * since the UX pass, issue 23, a new writer starts off and its switch sets activatedAt).
 * Locked writers (a downgraded plan) are skipped. Null when none is on.
 */
function pickDefaultAvatar(avatars) {
  let best = null;
  let bestAt = -Infinity;
  for (const a of Array.isArray(avatars) ? avatars : []) {
    if (!a || a.active !== true || a.locked === true) continue;
    const raw = a.activatedAt || a.createdAt;
    const at = raw ? new Date(raw).getTime() : 0;
    const t = Number.isFinite(at) ? at : 0;
    if (!best || t > bestAt) { best = a; bestAt = t; }
  }
  return best;
}

async function findDefaultAvatar(workspaceId) {
  if (!workspaceId) return null;
  const avatars = await Avatar.find({ workspace: workspaceId, active: true, locked: { $ne: true } })
    .select('_id active locked activatedAt createdAt')
    .lean();
  return pickDefaultAvatar(avatars);
}

/**
 * The voiceChoice a new article is created with: the workspace's default
 * writer as the article's own choice (so a later "None" is kept as None), and
 * the workspace's voice. Undefined when no writer is switched on (the article
 * then has no stored choice, as before). Never throws: a failed read must not
 * fail the create.
 */
async function initialVoiceChoice(workspaceId) {
  try {
    const avatar = await findDefaultAvatar(workspaceId);
    if (!avatar) return undefined;
    return { voice: VOICE_WORKSPACE, avatarId: avatar._id, avatarChosen: true, at: new Date(), by: 'default' };
  } catch (err) {
    console.error('[content-voice] default writer read failed (non-fatal):', err.message);
    return undefined;
  }
}

/**
 * What the next AI run would be given changes exactly when this changes: the
 * session voice payload (guide + rules, sessionVoice.sessionVoicePayload) and
 * the article's choice.
 */
function voiceSignature(payload, choice) {
  const h = crypto.createHash('sha256');
  h.update(JSON.stringify({ p: payload || null, c: choice || null }));
  return h.digest('hex').slice(0, 20);
}

module.exports = {
  VOICE_WORKSPACE,
  VOICE_NONE,
  isId,
  choiceOf,
  resolveBrandVoice,
  effectiveAvatarId,
  findActiveAvatar,
  findChosenAvatar,
  pickDefaultAvatar,
  findDefaultAvatar,
  initialVoiceChoice,
  voiceSignature,
};
