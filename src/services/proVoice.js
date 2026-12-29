'use strict';

/**
 * Pro voices in a workspace (Custom Voice, Dec 2026): who may use one, which
 * one a workspace chose, and how the choice stays single.
 *
 * The catalogue is static (config/proVoices). A pro voice has no BrandVoice
 * record: its id is the string 'pro:<slug>', never an ObjectId. Code that
 * looks a voice up by id must ask isProId first.
 *
 * Where the choice lives: Workspace.proVoice { slug, chosenAt, by }. A pro
 * voice that is set, known and entitled IS the voice in use; otherwise the
 * active custom voice is (activeBrandVoice.findActiveVoice is the one place
 * that decides). An older backend ignores the field.
 *
 * Entitled: the effective tier of the workspace's ORGANIZATION is not 'free'
 * (tierService: trials and the past-due grace count as paid, a trial that
 * never converted does not). A downgrade changes nothing in the data: the
 * choice is kept and simply does not apply until the organization pays again
 * or someone switches a custom voice on. Meanwhile the custom voice used last
 * stands in (activeBrandVoice.standInOf).
 */

const mongoose = require('mongoose');
const BrandVoice = require('../models/BrandVoice');
const Workspace = require('../models/Workspace');
const catalogue = require('../config/proVoices');
const tierService = require('./tierService');
const { generateProVoiceMarkdown } = require('./brandVoiceMarkdown');

const PREFIX = 'pro:';
const PRO_ID_RE = /^pro:[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ID_CHARS = 64;

const LOCKED_CODE = 'PRO_VOICES_LOCKED';
const LOCKED_MESSAGE = 'Pro voices come with every paid plan. Upgrade to use one.';

/** The id of a pro voice, known or not ('pro:<slug>'). */
function isProId(id) {
  return typeof id === 'string' && id.length <= MAX_ID_CHARS && PRO_ID_RE.test(id);
}

/** The catalogue entry of a voice id, or null (not a pro id, or unknown). */
function entryOf(id) {
  return isProId(id) ? catalogue.get(id.slice(PREFIX.length)) : null;
}

/**
 * The entry as the rest of the code sees a voice: a lean BrandVoice-like
 * object with the string id, `pro: true` and the writing guide.
 */
function asVoice(entry, workspaceId) {
  return {
    _id: `${PREFIX}${entry.slug}`,
    pro: true,
    slug: entry.slug,
    role: entry.role,
    workspace: workspaceId,
    name: entry.name,
    active: true,
    locked: false,
    settings: entry.settings,
    guide: entry.guide,
    content: generateProVoiceMarkdown(entry.settings, entry.guide),
    imageStyle: '',
    revision: 0,
  };
}

/** May this organization use pro voices? No organization counts as Free. */
async function orgEntitled(organizationId) {
  if (!organizationId) return false;
  const { tier } = await tierService.getOrgTierConfig(organizationId);
  return !!tier && tier !== 'free';
}

// Unit tests fake the models and never open a connection: there a read would
// wait for one, or throw. Once the process has connected, a failed read
// throws, so a caller can tell "no pro voice" from "lookup failed".
let connectedOnce = mongoose.connection.readyState === 1;
mongoose.connection.once('connected', () => { connectedOnce = true; });

/**
 * The workspace's stored choice and whether it applies.
 * @returns {Promise<{ entitled: boolean, inUse: object|null, paused: object|null, chosenAt: Date|null }>}
 *   inUse     the catalogue entry of the pro voice in use, or null
 *   paused    the entry of a chosen pro voice the plan no longer covers, or null
 *   chosenAt  when that pro voice was chosen
 */
async function workspaceProState(workspaceId) {
  const none = { entitled: false, inUse: null, paused: null, chosenAt: null };
  if (!workspaceId || !connectedOnce) return none;
  const ws = await Workspace.findById(workspaceId).select('organizationId proVoice').lean();
  if (!ws) return none;
  const entitled = await orgEntitled(ws.organizationId);
  const entry = ws.proVoice ? catalogue.get(ws.proVoice.slug) : null;
  return { entitled, inUse: entitled ? entry : null, paused: entitled ? null : entry, chosenAt: (entry && ws.proVoice.chosenAt) || null };
}

/**
 * The pro voice in use in this workspace (as a voice), or null. Reads the plan
 * only when a pro voice is chosen: most runs have none.
 */
async function findProVoiceInUse(workspaceId) {
  if (!workspaceId || !connectedOnce) return null;
  const ws = await Workspace.findById(workspaceId).select('organizationId proVoice').lean();
  const entry = ws && ws.proVoice ? catalogue.get(ws.proVoice.slug) : null;
  if (!entry || !(await orgEntitled(ws.organizationId))) return null;
  return asVoice(entry, workspaceId);
}

/**
 * The chosen pro voice the plan no longer covers: { entry, chosenAt }, or
 * null. Reads the plan only when a pro voice is chosen, as above.
 */
async function findPausedChoice(workspaceId) {
  if (!workspaceId || !connectedOnce) return null;
  const ws = await Workspace.findById(workspaceId).select('organizationId proVoice').lean();
  const entry = ws && ws.proVoice ? catalogue.get(ws.proVoice.slug) : null;
  if (!entry || (await orgEntitled(ws.organizationId))) return null;
  return { entry, chosenAt: ws.proVoice.chosenAt || null };
}

/**
 * The pro voice an article chose (as a voice), whatever the workspace uses.
 * @returns {Promise<{ voice: object|null, reason: ''|'gone'|'plan' }>}
 *   reason: why there is none ('gone' = not in this version's catalogue)
 */
async function findChosenProVoice(workspaceId, id) {
  const entry = entryOf(id);
  if (!entry) return { voice: null, reason: 'gone' };
  if (!workspaceId || !connectedOnce) return { voice: null, reason: 'plan' };
  const ws = await Workspace.findById(workspaceId).select('organizationId').lean();
  if (!ws || !(await orgEntitled(ws.organizationId))) return { voice: null, reason: 'plan' };
  return { voice: asVoice(entry, workspaceId), reason: '' };
}

/* ── Switching: one voice in use, also when people press at once ──────── */
//
// Two records hold the choice (the workspace, and the custom voices' `active`),
// and no single write changes both. So every switch-on takes a turn first: one
// atomic write on the workspace that counts Workspace.voiceTurn up and sets or
// ends the pro voice with it. Turns are unique and in order, on every server,
// and no clock takes part. The highest turn wins:
//  - each switch turns off the custom voices of lower turns, after its own write
//  - a custom voice whose write lands late looks once more, and steps back when
//    a later turn stands
// updatedAt never moves on the voices that go off: a switch is not an edit.

const QUIET = { timestamps: false };
const CLEAR = { $unset: { proVoice: '' } };

/** The next turn of this workspace, together with `change` to its record. */
async function takeTurn(workspaceId, change) {
  // Unit tests with fake models have one switch at a time and no workspace.
  if (!connectedOnce) return 1;
  const ws = await Workspace.findOneAndUpdate(
    { _id: workspaceId }, { ...change, $inc: { voiceTurn: 1 } }, { new: true, timestamps: false, projection: { voiceTurn: 1 } },
  ).lean();
  if (!ws) throw new Error('the workspace is gone');
  return ws.voiceTurn;
}

/** A voice with no turn was switched on before turns existed, or took over after a delete. */
const beforeTurn = (turn) => ({ $or: [{ turn: null }, { turn: { $lt: turn } }] });

async function turnOffBefore(workspaceId, turn, exceptId) {
  await BrandVoice.updateMany(
    { workspace: workspaceId, active: true, ...(exceptId ? { _id: { $ne: exceptId } } : {}), ...beforeTurn(turn) },
    { $set: { active: false } }, QUIET,
  );
}

/**
 * Put a pro voice in use (the caller checked the plan). Every custom voice
 * goes off.
 */
async function switchOn(workspaceId, entry, userId) {
  const choice = { slug: entry.slug, chosenAt: new Date(), by: userId ? String(userId) : '' };
  await turnOffBefore(workspaceId, await takeTurn(workspaceId, { $set: { proVoice: choice } }));
}

/** Switch this pro voice off. Another one chosen meanwhile stays. */
async function switchOff(workspaceId, slug) {
  await Workspace.updateOne({ _id: workspaceId, 'proVoice.slug': slug }, CLEAR, QUIET);
}

/**
 * Put a custom voice in use. The pro voice in use ends and every other custom
 * voice goes off. Turning a voice on is a choice (chosenAt): it is never
 * switched off as dormant.
 * @returns {Promise<object|null>} the voice as stored (hydrated), or null when
 *   it was deleted meanwhile
 */
async function switchOnCustom(workspaceId, voiceId) {
  const turn = await takeTurn(workspaceId, CLEAR);
  await turnOffBefore(workspaceId, turn, voiceId);
  // A later press of this same voice may be ahead: its higher turn stays.
  await BrandVoice.findOneAndUpdate(
    { _id: voiceId, workspace: workspaceId, ...beforeTurn(turn) },
    { $set: { active: true, chosenAt: new Date(), switchedOffAt: null, turn } },
  );
  await turnOffBefore(workspaceId, turn, voiceId);
  if (await laterChoice(workspaceId, turn)) {
    await BrandVoice.updateOne({ _id: voiceId, workspace: workspaceId, turn }, { $set: { active: false } }, QUIET);
  }
  return BrandVoice.findOne({ _id: voiceId, workspace: workspaceId });
}

/** Does a voice stand that was switched on after this turn? This turn ended the pro voice, so any that is set is later. */
async function laterChoice(workspaceId, turn) {
  if (await BrandVoice.findOne({ workspace: workspaceId, active: true, turn: { $gt: turn } }).select('_id').lean()) return true;
  if (!connectedOnce) return false;
  const ws = await Workspace.findById(workspaceId).select('proVoice').lean();
  return !!(ws && ws.proVoice);
}

module.exports = {
  PREFIX,
  LOCKED_CODE,
  LOCKED_MESSAGE,
  isProId,
  entryOf,
  asVoice,
  orgEntitled,
  workspaceProState,
  findProVoiceInUse,
  findPausedChoice,
  findChosenProVoice,
  switchOn,
  switchOff,
  switchOnCustom,
};
