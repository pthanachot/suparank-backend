/**
 * The assistant row STORED for a command run that wrote nothing.
 *
 * TWIN of the frontend's commandNoWriteReply / claimsEdits in
 * suparank/components/editor/layout/EditorChatBar.tsx. The live chat shows
 * that function's result; this one decides what a reload shows and what later
 * runs replay as conversation memory. Keep the two regexes, the two sentences
 * and the order of the rules in step: change one side, change the other.
 *
 * Replay, Nov 2026: /super-headings tried one edit, the command's rules
 * refused it, and the model then said "Edited one phrase.". The live chat
 * replaced that sentence, but the thread stored it, so a reload showed the
 * false claim and the next run was told the edit had happened.
 *
 * One deliberate difference: with NO model text this returns '' (the caller's
 * own "(run summary: ...)" fallback then applies), where the frontend shows
 * the neutral line. A refusal still wins over empty text on both sides.
 */

/** A command run's edits were all refused by the command's rules. */
const RULES_REFUSED_LINE = "The AI could not make this change within the command's rules. Nothing was changed.";
/** A chat (freeform) run's edits were all refused by the engine. */
const FREEFORM_REFUSED_LINE = 'The AI did not make that change. Nothing was changed.';
/** ... and the refusal was the size budget. */
const FREEFORM_SIZE_REFUSED_LINE = 'It would have removed most of the article. Ask for the removal explicitly if you want it.';
/** A command run ended without writing anything. */
const NO_CHANGES_LINE = 'No changes were made.';

// Same two expressions as the frontend (EDIT_CLAIM_RE / NO_EDIT_RE).
const EDIT_CLAIM_RE = /^(?:done\b|(?:edited|updated|changed|added|removed|replaced|fixed|applied|improved|inserted|revised|shortened|humanized|rewrote|rewritten|corrected|tightened)\b)|\b(?:i(?:'ve|\s+have)?\s+(?:just\s+|now\s+|also\s+)?(?:edited|updated|changed|added|removed|replaced|fixed|applied|improved|inserted|revised|shortened|rewrote|rewritten|corrected|tightened|made))\b|\b(?:has|have)\s+been\s+(?:edited|updated|changed|added|removed|replaced|fixed|applied|improved|inserted|revised|shortened|rewritten|corrected|made)\b|\b(?:changes|edits|updates)\s+(?:were|are)\s+(?:made|applied)\b/i;
const NO_EDIT_RE = /\b(?:no|not|nothing|never|unable|cannot|can't|couldn't|didn't|wasn't|weren't|haven't|hasn't|already)\b/i;

/** Does this model text claim an edit was made? */
function claimsEdits(text) {
  const t = typeof text === 'string' ? text.trim() : '';
  return !!t && EDIT_CLAIM_RE.test(t) && !NO_EDIT_RE.test(t);
}

/**
 * @param {object} run
 * @param {boolean} run.commandRun       a slash command (sequential mode)
 * @param {number}  run.docWrites        document writes the server observed
 * @param {boolean|null} [run.documentChanged] the engine's net verdict
 * @param {string}  [run.stopReason]
 * @param {number}  [run.refusedEdits]   edits the command's rules refused
 * @param {string}  modelText            the text that would be stored
 * @returns {string} the text to store
 */
function storedCommandReply(run, modelText) {
  const text = typeof modelText === 'string' ? modelText : '';
  const r = run || {};
  if ((Number(r.docWrites) || 0) > 0) return text;
  // A chat (freeform) run whose edits were ALL refused and that wrote nothing:
  // never store the model's claim of an edit. Twin of the frontend's
  // freeformRefusedReply.
  if (!r.commandRun) {
    if (r.documentChanged !== true && (Number(r.refusedEdits) || 0) > 0) {
      return r.refusedReason === 'size' ? FREEFORM_SIZE_REFUSED_LINE : FREEFORM_REFUSED_LINE;
    }
    return text;
  }
  // Only a command run that wrote nothing is re-worded below.
  if (r.documentChanged !== true && (r.stopReason === 'edits_refused' || (Number(r.refusedEdits) || 0) > 0)) {
    return RULES_REFUSED_LINE;
  }
  const t = text.trim();
  if (!t) return '';
  if (claimsEdits(t)) return NO_CHANGES_LINE;
  return text;
}

module.exports = {
  storedCommandReply, claimsEdits, RULES_REFUSED_LINE, NO_CHANGES_LINE,
  FREEFORM_REFUSED_LINE, FREEFORM_SIZE_REFUSED_LINE,
};
