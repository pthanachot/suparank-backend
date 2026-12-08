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

const VOICE_WORKSPACE = 'workspace';
const VOICE_NONE = 'none';

const isId = (v) => typeof v === 'string' && mongoose.Types.ObjectId.isValid(v) && /^[a-f0-9]{24}$/i.test(v);

/** The article's stored choice, normalized: { voice, avatarId, avatarChosen }. */
function choiceOf(content) {
  const c = content && content.voiceChoice && typeof content.voiceChoice === 'object' ? content.voiceChoice : {};
  const raw = typeof c.voice === 'string' ? c.voice.trim() : '';
  const voice = raw === VOICE_NONE ? VOICE_NONE : (isId(raw) ? raw : VOICE_WORKSPACE);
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
  voiceSignature,
};
